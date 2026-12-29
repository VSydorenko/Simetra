# Users, membership and rights

Forms of the people and rights declarations; the router is `SKILL.md`.

Contents:

- Users, authorship and membership
- Rights declarations
- Rights sets and roles
- Adopted membership and assignment sources
- Personal documents (`personalVariants`)
- Who reads what
- Who writes what
- Generated privileges
- Platform roles
- Reading past row-level security
- Carrier copies

## Users, authorship and membership

People are platform data, not tables you write yourself:

- **Users catalog.** A Catalog with `"role": "users"` is the project's users
  catalog: at most one per project, `scope: "none"`, a description (the
  display name filled from the account). The compiler adds the standard
  `userKind` and `invalid` attributes. Every non-anonymous account of the
  identity provider gets a row through the platform's provisioning; an
  anonymous sign-in gets one when it is converted to a permanent account.
  Provisioning inserts only the key
  and the description, so the catalog's own attributes must accept that
  insert: a `required` attribute needs a `defaultValue` that passes the
  attribute's own checks, a unique attribute takes no default other than
  `{ "fill": "newUuid" }`, and its module has no row rule
  (`users.provision-unsafe` names the reason).
- **Scope root.** The users catalog may be the `root` of a scope kind
  (`{ "object": { "kind": "Catalog", "name": "<users catalog>" } }`) while
  staying `scope: "none"`; references to it from any scope kind are plain
  references, without `crossScope`. Do not point a root or a foreign key at
  the provider's account table.
- **Authorship.** `trackAuthor: true` on a Catalog or a Document adds the
  standard `createdBy` and `updatedBy` references to the users catalog;
  without a users catalog it is an error (`users.catalog-missing`). Under a
  command the platform forces `createdBy`/`updatedBy` to the current user;
  `createdBy` never changes; a `beforeWrite` handler may not assign them,
  and a subscription may not list them in `whenChanged`.
  Outside a command (an import, a migration) whoever writes the row sets
  them.
- **Membership.** A scoped catalog with `membership: { "user": "<attribute>" }`
  is the membership of its scope kind: the attribute is a scalar `Ref` to the
  users catalog, nullable for an invited member without an account. The
  compiler derives one member per user and scope value and generates a
  "my member" function; a scope kind with `"setFunction": "membership"` gets
  its scope set function from that catalog. Use it instead of a hand-written
  member table and set function. One membership catalog per scope kind.

A scope kind needs its root (scoped by the kind itself) and, with
`"setFunction": "membership"`, a membership catalog; none of the three compiles
alone, so `add` creates them in one change with `objects`. Every existing
object that takes a scope must already declare one (`"scope": "none"` or a
kind), or the first kind fails with `scope.declaration-missing`:

```json simetra:add
{
  "target": { "kind": "Project" },
  "collection": "scopeKinds",
  "element": {
    "name": "org",
    "root": { "object": { "kind": "Catalog", "name": "Organization" } },
    "setFunction": "membership"
  },
  "objects": [
    { "kind": "Catalog", "name": "Organization", "data": { "scope": "org" } },
    {
      "kind": "Catalog",
      "name": "OrgMember",
      "data": {
        "scope": "org",
        "membership": { "user": "user" },
        "attributes": [
          {
            "name": "user",
            "type": "Ref",
            "ref": { "kind": "Catalog", "name": "Users" }
          }
        ]
      }
    }
  ]
}
```

The platform layer (identities, the current user, provisioning) lives in the
PG schema `simetra`, generated when a users catalog exists, or when the
project has a membership source (then only the current-user function, no identities table). The schema is
reserved: no object, `defaultSchema`, set function, external reference,
event handler or SQL unit may use it, and there is no `metadata/sql/simetra/`
folder (`schema.reserved`). In SQL, the
current user is `(select simetra.current_user_id())`, written exactly so in a
policy (`sql.bare-current-user` rejects a bare call there); it is `NULL` for
an anonymous session or an anonymous sign-in of the provider, a service
session and an invalid user.

## Rights declarations

A **carrier** is an attribute of the object, or a two-step path
`["<ref attribute>", "<attribute of its target>"]`; every step stays inside
the tenant (`rights.carrier-cross-tenant`), and the first step points to an
object of a kind, not to an adopted `CustomTable`
(`rights.carrier-path-adopted`: the platform keeps a copy of the path's value
with a trigger on the target table, see "Carrier copies").

- **`customActions`** — actions beyond the standard ones of the kind; each
  gets an id, `requires` names standard action words or other custom actions
  of the object, `effects` says what it writes. The name is unique among the
  object's attributes, tabular sections and custom actions.
  `{ "name": "<action>", "requires": ["update"], "effects": { "header": ["<attribute>"] } }`
  Effects only on a kind with a writing standard action (not an accumulation
  register or a recorder-subordinate information register),
  `tabularSections: true` only on a kind with tabular sections, and never a
  transition column (`posted`, the deletion mark) or an immutable column in
  `header` (`rights.custom-action-effects`, reasons `transitionColumn` and
  `immutableColumn`). Immutable on a catalog or a document: the `ref` key, `createdBy`,
  `updatedBy`, `createdAt`, `updatedAt`, `version`, `predefinedName`, the
  platform attributes of the users catalog. On an independent information
  register: the scope column, every dimension and `period`, so `header` names
  only resources and attributes. On other kinds: the `ref` key, `createdBy`
  and `updatedBy`.
- **`ownership`** — carriers whose `Ref` names the owner of a row (a member
  or a user). `"ownership": ["<attribute>", ["<ref attribute>", "<attribute>"]]`
  The target is the users catalog, the membership catalog of the object's own
  scope kind, or the adopted table of that scope kind's membership source
  (`rights.ownership-target`); `"ref"` (the key) owns only rows of the users
  catalog. On the users catalog itself, in a project with roles and a
  membership catalog or a membership source, `"ref"` is the only carrier allowed
  (`rights.ownership-target`): use `"ref"`, or give a role `read` on the users
  catalog at extent `any`. An adopted target needs a `UNIQUE (<scope column>, <key>)`, so the
  reference becomes a composite foreign key within the scope.
- **`rightsContainer`** — the catalog is a rights container: roles can be
  assigned on its rows. `"rightsContainer": true`
- **`containerBinding`** — the `Ref` attribute that binds a row to its
  container. `"containerBinding": "<attribute>"`; the path form
  `["<ref attribute>", "<attribute>"]` is a schema error (it stays valid for
  `ownership` and `access`). The target is a `rightsContainer` catalog (a
  direct binding) or an object with its own `containerBinding` (a chain, of
  any length: comment → task → project, where only the project is a container). The container of a row is the first
  `rightsContainer` the chain reaches, so a container never continues the
  chain. A hierarchy (a kind whose rows point at a parent row of the same
  kind) is not a chain: bind every node directly to its container, never
  through the parent attribute, because a binding to the kind itself is a
  cycle. Any cycle in the kind graph, including a
  reference to itself and two containers bound to each other, is
  `rights.container-binding-cycle` on every kind of the cycle; a target that
  is neither a container nor bound is `rights.container-target`.

  A chained row carries a platform-owned copy of its binding, a standard
  column named from the binding attribute and the end column of the direct
  binding (`rights.carrier-column-taken` on a clash). The platform writes it;
  a value in a request is ignored. A read policy compares only that column, so
  the cost of a read does not grow with the chain. A container role reads the
  chained row when the grant covers its kind.

  **Rebinding.** Changing the binding attribute of a row whose kind has chained
  descendants moves all of them to another container. Besides the right to
  update the row itself, the actor needs `update` at extent `any` on every
  descendant kind, on every level below, in the container before and in the
  container after: through a role on that container or a scope-level role.
  An empty binding on either side needs the scope-level right. Otherwise the
  command fails with `command.forbidden` / `no-right`, and the database error
  names the descendant kind; the check runs before any copy is rewritten. A
  change made by a `beforeWrite` handler is judged the same way. Moving a row
  between targets of the same container needs no extra right, and neither
  does the copy update that a rebinding cascades. Outside a command
  (maintenance, a plan data step) the check does not run.

  **Limits.** Reading costs the same at any depth. Writing pays: a rebind
  rewrites the copies of all descendants on every level below, in the same
  transaction, one `UPDATE` per level through the foreign key index. Measured
  on one developer machine (16 cores, Postgres 17 on the local stack, light
  load), one task moved between two projects, 5 replies per
  comment: 10 comments (60 copies) 6.5 ms median, 100 comments (600 copies)
  47 ms, 1 000 comments (6 000 copies) 489 ms (p90 528 ms), roughly 80 µs per
  rewritten row. Keep the number of descendants of one row that can be
  rebound in a single command in the low thousands, and give a deep or wide
  subtree its own container instead of rebinding it.

- **`access`** — the project access dimensions that narrow the rows, each with
  its carrier to the dimension's value catalog.
  `"access": [{ "attribute": "<attribute>", "dimension": "<dimension>" }]` or
  `{ "ref": ["<ref attribute>", "<attribute>"], "dimension": "<dimension>" }`.
  A register maps only a dimension of its own (`"attribute"`), never a
  resource, an attribute or a path (`rights.register-access-dimension`): its
  movements and totals are read by the same dimensions.
- **`accessDimensions`** (project) — a value catalog plus where the current
  user's values come from: a relation object or a verbatim SQL function.
  `{ "name": "<dimension>", "target": <catalog ref>, "values": { "relation": { "object": <ref>, "subject": "<field>", "value": "<field>" } } }`
  or `"values": { "function": { "name": "<function>" } }`.
  A read policy is named after the dimension, so a name that is `any` or
  `own`, or starts with `own_` or `in_` (in snake case), is
  `rights.dimension-name-reserved`.
  The function is verbatim SQL of a closed form: no arguments,
  `RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''`
  with an `AS $$ … $$` body,
  every name schema-qualified (also in the views it reads and the `sql`
  functions it calls; a `plpgsql` function in that chain is refused), and no
  `simetra.*` object except `simetra.current_user_id()`
  (`rights.dimension-function-*`). Only the platform calls it, and only its
  owner has `EXECUTE`: a direct call from application SQL is
  `sql.dimension-values-direct-call`. There is no wrapper: a grant with
  `"extent": { "dimension": "<name>" }` limits rows by the dimension, and any
  other need takes your own function with its own query.
  With system rights catalogs, every relation that this function or a
  verbatim scope set function reads must be a table of a kind, an adopted
  table (`CustomTable`) or a model view over them. Anything else fails with
  `rights.snapshot-source-unknown`, which names the relation and the function
  that reads it: the platform watches only those tables for the actor
  snapshot ("Rights inside a transaction" below). Read the data from such a
  table instead, or remove the read.
- **`membershipSources`** (project) — an adopted table that holds the
  membership of a scope kind instead of a membership catalog.
  `{ "name": "<source>", "scopeKind": "<scope kind>", "table": <CustomTable ref>, "columns": { "scope": "<column>", "user": "<column>", "active": "<column>" }, "where": [<condition>] }`
  (`active` and `where` are optional). See "Adopted membership and assignment sources".
- **`assignmentSources`** (project) — an adopted table that holds role
  assignments of one level: `"global"`, `{ "scopeKind": "<scope kind>" }` or
  `{ "container": <ref> }`.
  `{ "name": "<source>", "assignedOn": "global", "table": <CustomTable ref>, "columns": { "member": "<column>", "role": "<column>" }, "where": [<condition>] }`
  (`columns` also takes `scope`, `container` and `active`). See "Adopted
  membership and assignment sources".

Dimensions and sources are project elements: add them to the project root
(`"target": { "kind": "Project" }`) and rename or delete them by
`{ "kind": "Project", "element": ["<name>"] }`; their names are unique among
all named elements of the project.

## Rights sets and roles

A **rights set** (`rights-sets/<Name>/<Name>.meta.json`) is a named group of
grants; a **role** (`roles/<Name>/<Name>.meta.json`) is what an assignment
gives a member. Both get an id from `fix` and have no physical name.

```jsonc
{
  "kind": "Role",
  "name": "<role>",
  "assignedOn": "global" | "everyUser" | { "scopeKind": "<scope kind>" } | { "container": <catalog ref> },
  "include": [{ "kind": "RightsSet", "name": "<set>" }],
  "grants": [
    { "grantAll": { "extent": "<extent>" } },
    { "grant": { "objects": [<object ref>], "actions": ["<action>"], "extent": "<extent>" } },
    { "deny": { "objects": { "withAction": "<standard action>" }, "actions": ["<action>"] } }
  ]
}
```

A set has the same `include` and `grants`, without `assignedOn` and without
`deny`. A role also takes `fullAccess`, `order`, `assignable`, `maxHolders`,
`rootCreator` and `sourceKeys` (`[{ "source": "<assignment source>", "key": "<key>" }]`,
the role's key in an adopted assignment table of the same level). `fullAccess`
and `deny` exclude each other (`rights.full-access-deny`): list the grants
instead, or deny in the delta of a custom role.

**Levels** (`assignedOn`) decide which objects a role's grants may touch:

- `"global"` — per user; in a project with scope kinds, unscoped objects only.
- `{ "scopeKind": "<scope kind>" }` — per member of a tenant: every action on
  objects of that scope kind, only `read` on unscoped ones. The scope kind
  needs a membership.
- `{ "container": <ref> }` — per row of a `rightsContainer` catalog: objects
  whose `containerBinding` chain ends in it. Any such assignment also gives
  implicit `read` of the container's own row, even for a role with no grants.
  It covers that row only: not its tabular sections, no write, no
  change-channel subscription, and a `rights_require` check without a target
  row does not take it.
- `"everyUser"` — every valid user without an assignment: unscoped objects,
  `own` or a dimension extent only, no `fullAccess`, no source keys.

**Grants:**

- `include` — the sets' grants become the role's; includes are transitive,
  a cycle is an error.
- `grantAll` — every action the level allows on every object of the level
  that supports the extent; an object without it is skipped.
- `grant` — the listed actions on the objects. `objects` is a list of
  references or `{ "withAction": "<standard action>" }` (every object of the
  level that has it). A custom action is granted on exactly one listed object.
- `deny` — only in a role: removes rows after the includes are expanded, with
  the given extent or, without one, every extent of the actions. On an
  independent information register, denying `read` or `write` also removes
  `append` of the same extent. To keep `append`, name it in the role's own
  `grant` with a list of objects (`grantAll`, `withAction` and an included set
  do not count), or add an `allow` row for `append` to a custom role in the
  database. In the role file, `deny` of `append` itself always wins.

**Extents:** `"any"`, `"own"` (the object needs `ownership`) or
`{ "dimension": "<dimension>" }` (the object maps it in `access`). `any`
covers `own` and every dimension, so `X@any` also yields `X@own` and
`X@<dimension>`; `own` and dimensions do not cover each other. An action's
`requires` is met at the same extent or at `any`.

The compiler reports these as `rights.*` (for example `rights.grant-level`,
`rights.extent-unsupported`, `rights.requires-missing`,
`rights.custom-action-multi-object`, `rights.include-cycle`); the full set is
the compiler's rule catalog. Changing a role's level is an
`identity.assigned-once-changed` error; renaming its scope kind or container
is not.

## Adopted membership and assignment sources

A membership source and an assignment source make the rows of an adopted
table give rights: the platform reads them in its rights functions, the same
way as a membership catalog and the system rights catalogs. A role takes its
key in such a table through `sourceKeys`.

- **Member.** The member of a membership source is the table key, so the
  table needs a primary key of one uuid column
  (`rights.source-member-key`). The system rights catalogs of the scope kind
  refer to the member by a composite foreign key within the scope, so the
  table metadata also needs `UNIQUE (<scope column>, <key>)` in `uniques`
  (`rights.source-member-unique`). The `scope`, `user`, `member` and
  `container` columns are uuid, `active` is boolean
  (`rights.source-column-type`). A table with
  `rowLevelSecurity: forced` is refused (`rights.source-forced-rls`).
- **Without a users catalog.** The user is the `sub` claim of the session read
  as a uuid; the source's user column holds that uuid.
- **Rows.** `where` is a conjunction of conditions on columns of the table,
  `{ "column": "<column>", "equals": <string | boolean | integer> }` or
  `{ "column": "<column>", "isNull": true | false }`; rows that fail it are
  not part of the source. Use it when one table holds several kinds of rows.
  The plan does not report rows cut off by `where` as unknown role keys.
- **Scope of an assignment row** (`columns.scope`, scope level only): a column
  whose value must equal the scope of the member; `null` takes the scope from
  the member; omitted means the `scopeColumn` of the table. Omitted on a
  table without `scopeColumn` is `rights.source-scope-column`. The field on
  another level is the same error.
- **Role through a reference.** `columns.role` is either a column holding the
  role key or `{ "column": "<column>", "references": <CustomTable ref>, "key": "<column>", "where": [<condition>] }`:
  the column is a uuid reference to an adopted role table, `key` is the role
  key there, and the role `where` keeps only the roles of the source (custom
  roles with the same key do not turn a system role on). The role table needs
  a single-column uuid primary key (`rights.source-role-key`, reason
  `primaryKey`). Without a role `where` the `key` column must be unique on
  its own: a non-deferrable unique constraint or a unique index without
  predicate, operator class or collation; otherwise
  `rights.source-role-key`, reason `ambiguous`.
- **Two sources over one table** (for example global and per-scope
  assignments in one table) need `where` conditions that provably exclude
  each other on one column; add one discriminator column (for example
  `scope_type`) and give each source a different literal, or a literal
  against `isNull`. Otherwise `rights.source-where`, reason `shared`.
  `rights.source-where` also reports a condition on a column that is not
  text, uuid, boolean or integer, and an `equals` literal of the wrong type
  (`isNull` is allowed on any column).
- **Verbatim set function.** A scope kind with its own `setFunction` (SQL you
  write) must apply the same `where` and `active` conditions of its
  membership source, or the tenant boundary will differ from the platform's
  own "my scopes" function. Only the platform calls it, and only its owner has
  `EXECUTE`: a direct call from application SQL is
  `sql.scope-set-direct-call`. Call
  `simetra.rights_scope_set('<scope kind id>'::uuid)` instead; a policy with
  an external role in `TO` cannot execute that, so it calls a policy function
  in a closed schema, and the function calls the wrapper. Adding the scope kind
  to a project whose SQL already calls the function directly is refused and
  writes nothing: write the kind into `project.meta.json` yourself with the
  `id` the refusal prints, remove the record of the function from its
  `.functions.json`, if there is one, then make the replacements it names.
- **Grants.** The application role that applies the metadata owns the rights
  functions (`SECURITY DEFINER`), so it needs `USAGE` on the schema of
  every source and role table, `SELECT` on every such table, and, when a table has row level security enabled,
  must own it or have `BYPASSRLS`; `plan` refuses to write a plan otherwise
  (`plan.rights-source-access`). Rows with a role key no role declares in
  `sourceKeys` grant nothing; `plan` reports them
  (`plan.rights-source-unknown-keys`).
- **Promotion into rights catalogs.** Promoting a table into a membership or
  role-assignments catalog, and turning an existing object into such a
  catalog, is refused until #752 (`promote.unit-unsupported`,
  `plan.rights-catalog-entry`). A table that is a rights source stays a
  CustomTable (`rights.source-table`).
- **The platform only reads sources.** Whatever writes a source table
  belongs to the application; the rights safeguards (last-holder guards,
  versions, the rights journal) do not apply to those writes, which the
  compiler notes as `rights.adopted-source-writes`.
- **Commands do not write sources.** The platform puts no actor snapshot
  trigger on an adopted source, its role table or another `CustomTable` that
  the rights facts read. Application SQL inside a command cannot write one; if
  host code writes a source, do it outside a command.
- **Deleting a member.** A member of an adopted membership referenced by
  platform role assignments cannot be deleted until those assignments are
  removed (foreign key violation `23503`).

## Personal documents (`personalVariants`)

A catalog with `"role": "personalVariants"` keeps the documents each user owns
alone, such as the default list variant of a screen. An application declares
the catalog and one grant; the platform derives columns, policies and checks.
The project needs a users catalog, and holds at most one catalog of this role.

```json
{
  "id": "<uuid>",
  "kind": "Catalog",
  "name": "PersonalVariants",
  "physicalName": "personal_variants",
  "kindLabel": "personal_variants",
  "scope": "none",
  "role": "personalVariants"
}
```

The file takes only `$schema`, `id`, `kind`, `name`, `physicalName`,
`kindLabel`, `schema`, `role`, `scope` (always `"none"`), `title`,
`description` and `standardAttributeOverrides` (titles and descriptions);
another key is `catalog.role-file-key`. No other metadata refers to the
catalog except a grant, `selfSignUpAccepted` and a subsystem
(`catalog.role-reference`).

A role assigned on `everyUser` must grant all of `read`, `create`, `update` and
`markDeletion` with extent `own` (several such roles may grant them together);
otherwise the compiler reports `rights.role-grant-missing` with the entry to
add, and no `deny` may remove them. Add `delete` when users may erase their
rows for good.

```json
{
  "id": "<uuid>",
  "kind": "Role",
  "name": "PersonalVariantOwner",
  "assignedOn": "everyUser",
  "grants": [
    {
      "grant": {
        "objects": [{ "kind": "Catalog", "name": "PersonalVariants" }],
        "actions": ["read", "create", "update", "markDeletion"],
        "extent": "own"
      }
    }
  ]
}
```

- The only extent is `own`, and the owner is the author (`createdBy`).
  `grantAll` with `any` grants nothing here, `fullAccess` gives the user's own
  rows only, a wider explicit grant is `rights.extent-unsupported`.
- A request with the `act` claim (an agent) cannot read or write the object,
  and agent tools do not list it.
- With open self sign-up the grant is named by the `project.self-sign-up`
  warning, like other `everyUser` grants.
- Attributes: `documentKind`, `target` (the id of an object or report) and
  `sharing` (only `"personal"`, the default) are set on create and never
  change; `description` is the name; `body` is JSON up to 64 KB.
- `body` is `{ "kind": <documentKind>, "format": <number>, … }`, judged by the
  server against the strict schema of that kind and format (for
  `defaultVariant`, format 1: `{ "kind": "defaultVariant", "format": 1,
"variant": "<variant id>" }`). Refusals are `command.invalid` on `body` with
  `reason` `body-shape` or `format-unknown` (`detail` names the place inside the
  body), `format-older` when the new format is lower than the stored one, and
  `too-large`. A `kind` that differs from `documentKind`, or a `create` without
  `body`, is `command.constraint`.
- Changes do not send realtime signals: another tab or device sees them when it
  reads again.

## System rights catalogs

The system rights catalogs are Catalogs with `"role": "rightsRoles"` (custom
roles; standard tabular section `delta`) or `"role": "roleAssignments"`. Their
level is the catalog's own scope. A custom action on one is
`rights.system-catalog-custom-action`.
Run `simetra roles` before the first `plan` on a new database.

To administer rights, grant `read` and `administerRights` explicitly on the
system catalog at extent `any`. Neither `grantAll` nor `withAction` selects
system catalogs; a role with `fullAccess` includes their administration at
its own level. A container role cannot administer a scope's rights catalogs.
A rights administrator role must also grant `read` on the membership catalog
of its level; `administerRights` gives no implicit read, so without it an
assignment cannot address a member.
Use `administerRights` as the command's root action. It has no natural DML
counterpart, so another command cannot write a rights catalog as a side effect.

Rights changes are checked at transaction end against the actor's rights
captured before its first command change. The effective rights added by a
custom role or assignment must be covered by that snapshot. This includes
rights enabled by removing a denial or satisfying an action's requirements.
Changing an assignment's member or container checks the full new grant.
A transaction can create a role and then add its restricting denials before
the final check. A custom role that an assignment still references cannot be
deleted: marking it for deletion fails with `command.forbidden`, detail
`role-in-use`, and a physical delete fails with a foreign key violation
(`23503`). Other failures use `command.forbidden` with detail `escalation`.

Removing the last effective direct holder of a `fullAccess` archetype fails
with detail `last-full-access`. Custom roles based on that archetype do not
count as holders. Transfer the assignment within one transaction. Deleting
the scope root in that transaction removes the check when the assignment's
scope is bound to that root by a foreign key. Concurrent changes may need a
transaction retry after a serialization failure or deadlock.

An occupied membership row cannot be reassigned to another user. Only the
invited user can fill an empty user reference, and only if that user does not
already belong to the scope.
A row cannot be re-inserted under an id that a rights assignment still
references; for a user, a membership row also blocks it. Other application
references do not block re-insertion. Commands do not change the users
catalog's `invalid` or `userKind`; provider provisioning and invalidation
remain platform operations.

Direct writes without command context fail with detail `rights-context`.
Platform tools use a maintenance mode that bypasses only the actor's grant
subset check, preserving the in-use-role and last-holder checks. Application
SQL must not enable it, and neither the identity provider's login
`simetra_auth` nor the platform's runtime login `simetra_runtime` can enable
it.
`TRUNCATE` is refused for guarded rights, membership, user and dimension
relation tables, including in maintenance mode.

For a rights cache key, combine `simetra.rights_projection_version()` with
`simetra.rights_versions()`: the former identifies the compiled rights rules,
the latter tracks changes in the caller's scopes. Writes to adopted tables
do not bump the rights version, because the platform puts no triggers on
them: this covers adopted membership and assignment sources and a dimension
relation that is an adopted `CustomTable`. The platform rights journal
records changes to system rights catalogs in the same transaction, including
the actor (null for maintenance), reason, and before/after images.

When applying metadata changes, inspect the plan's `plan.rights-orphans`
warnings about orphaned role, assignment and delta references; those rows
grant no matching rights. Clean them with commands ("Rights administration
commands" below).

A code change of a role (for example, `fullAccess` replaced by a list of grants)
may leave scopes without an effective `fullAccess` holder. The plan then has the
permission item `access:fullAccess:<hash>`, whose lines name every such scope.
Check that each of them still has a person who can administer it, for example a
holder of a role that grants `administerRights`; if it must keep full access,
assign a `fullAccess` role there first and plan again. If the loss is intended,
pass the token in `allow`. It covers only this list: one more scope in a later
plan is a new token. Without it `apply` refuses with `apply.permission-required`.
A scope that nobody can administer is repaired with `simetra rights-maintenance`
(`tenantFullAccess`), which needs an assignable role of that level with
`fullAccess` in the model; otherwise it refuses with `maintenance.role-level`. If
the model has no such role left, first put it back in the metadata and apply the
plan.

## Rights administration commands

Administer rights with the ordinary operations of the system rights
catalogs through `runtime.run` (`simetra/server`). Every operation on them
runs under `administerRights`:

- custom role: `create`, `update` with `expectedVersion` (the `delta`
  tabular section is replaced whole: name every existing line in the array
  or in `deleteIds`), `markDeletion` on the roles catalog;
- assignment: `create`, and `delete` with `expectedVersion`, on the role
  assignments catalog.

The runtime adds no rights checks of its own. The database judges the
transaction at `COMMIT`, and the runtime maps its refusals:
`command.forbidden` with `escalation`, `role-in-use` or `last-full-access`,
and `command.conflict` for a stale version. Assigning a role to yourself
fails at `COMMIT` with `escalation`.

**Rights inside a transaction.** A command uses the rights its actor had
when its transaction started. Before the first change of a table that feeds
the actor's rights (role assignments, custom roles, membership, users,
dimension relations, tables read by verbatim dimension and scope set
functions), the database takes a snapshot of those rights. The command core,
row level security and the rights functions then read the snapshot until the
transaction ends. So a right granted inside a command's transaction takes
effect from the next transaction: a phase or hook that uses a role the batch
has just assigned to its own actor fails with `command.forbidden`, reason
`no-right`, and a read returns no rows. This also holds for host code that
writes with the runtime login directly. Phases and hooks may run in any
order: a membership `onWrite` that assigns a role with `ctx.run` does not
limit the next phases of the batch. A read only transaction does not take a
snapshot.

**Transfer `fullAccess`** in one batch: assign the archetype to the new
holder and delete your own assignment, in either order. The last-holder check
runs at `COMMIT`, and the command core reads your rights at the start of the
transaction.

**Clean orphans.** `simetra plan --format json` returns `rightsOrphans` with
`roles`, `assignments` and `deltas`, also when the status is `unchanged`.
Each entry has the catalog `object`, the row `id`, the expected `version`
and, on a scope level, the `scope`. A delta row and an assignment of an
orphan role also have the `role` id; the version of a delta row is its
role's version. The list is complete; the warning text shows only the first
rows. Send one batch in this order:

1. `delete` every entry of `assignments`;
2. `markDeletion` every entry of `roles`;
3. `update` every role named in `deltas`: the rows that stay go in
   `tabularSections.delta`, the ids of the orphan rows in `deleteIds.delta`.

`update` replaces the whole delta. A row that is in neither list fails with
`command.invalid`, reason `tabular-rows-missing`. Read the rows of a role with
`runtime.read(session, { object, tabularSection: "delta", owner })`, where
`owner` is the role id, and send back only the row key and the attributes of
the section. A stale version fails with `command.conflict`; run `plan` again
and rebuild the batch.

## Tenant creation

A tenant is a row of a scope root: the catalog its scope kind is rooted on.
The scope kind, not the creator's role, picks the model:

- **Creator model**: the scope kind has a scope role with `rootCreator: true`.
  The `create` of the root also inserts the creator's member row and assigns
  the creator that role, in the same transaction. The creator holds the role
  in exactly the new scope already inside this transaction; `COMMIT` judges
  everything else as usual.
- **Operator model**: no `rootCreator` role. The root is created without a
  member, and the first owner comes from `tenantFullAccess` of the rights
  maintenance tool.

**The right to create a root** comes only from an explicit `create` grant on
the root in a `global` or `everyUser` role. `grantAll`, `withAction` and
`fullAccess` do not give it, and a scope or container role cannot grant it
(`rights.grant-level`). Self-service is `everyUser` with `create@own`: the
root needs `trackAuthor` and `"createdBy"` in its `ownership`
(`rights.root-create-author`), because the new row has no other owner. An
operator is a `global` role with `create@any`. Creating a root needs no
`read` on it. A global `fullAccess` holder can still assign a global role
that grants it.

**A scope kind with `rootCreator`** needs (each is a compiler error):

- a membership catalog with `membership`, not an adopted membership source
  (`rights.root-creator-membership`);
- `setFunction: "membership"` (`rights.root-creator-set-function`);
- the system role assignments catalog of its level
  (`rights.root-creator-assignments`), and no required attribute without a
  `defaultValue` on that catalog (`rights.root-creator-assignment-required`):
  the creator's assignment is inserted with the key, scope, member and role
  only;
- `rootCreator` on a scope role (`rights.root-creator-level`), on one role of
  the scope kind (`rights.root-creator-duplicate`);
- no SQL subscription (`beforeWrite`, `onWrite`) that fires on `INSERT` of
  its membership catalog or role assignments catalog
  (`rights.root-creator-subscription`): the platform writes the creator's
  rows as the table owner. Put that logic in a command hook of the catalog.

A `rootCreator` role without `fullAccess` and without `administerRights` on
the rights catalogs of its level gets the warning
`rights.root-creator-no-admin`: the creator could not assign roles in the new
tenant. A `rootCreator` role on a scope kind whose root no command creates
(the root is `Users`: provisioning creates its rows) gets the warning
`rights.root-creator-unreachable`: no tenant creation assigns the role, so
assign the first role with the operator tool.

**The operation** goes through `runtime.run` like any other:

```jsonc
{
  "action": "create",
  "object": { "kind": "Catalog", "name": "<root>" },
  "values": { "description": "Acme", … },
  "creatorMember": { … }
}
```

- Do not pass `id`: the runtime generates the root id (and the member row id)
  once per `runtime.run`, and a retry reuses them. A `ctx.run` from a hook
  generates new ids on each attempt, because the hook runs again. `id` or `tabularSections` on a root
  `create` fails with `command.invalid`; fill tabular sections with a later
  `update`.
- `creatorMember` holds attributes of the creator's member row that a command
  may insert; the platform sets the key, the scope and the user. It defaults
  to `{}`. It is allowed only on the root of a kind with `rootCreator`. A
  missing required attribute, or a reference to a row that is missing or that
  the creator cannot read, fails with `command.invalid` and the path
  `creatorMember.<attribute>`.
- When the root or the membership catalog has a `beforeWrite`, the right to create the root is
  judged first, once for both: without it no hook runs.
- Hooks run in this order: `beforeWrite` of the root, `beforeWrite` of the
  membership catalog (draft `{ values: creatorMember }`, `ctx.id` is the
  member row id, `ctx.isNew`), `onWrite` of the root, `onWrite` of the
  membership catalog. A membership `onWrite` may assign more roles with
  `ctx.run`; `COMMIT` judges them as ordinary commands.
- `operations[0].row` of the result is the root row. In the operator model the creator
  cannot read the new root, so the row has only its key and version.
  The member row goes only to the membership `onWrite`. If the
  `rootCreator` role cannot read the membership catalog, that row also has
  only its key and version. The database assigns the version: never assume
  that a new row has version `1`.

The rights journal records the creator's assignment with the reason
`root-creator`. A later change of that assignment is an ordinary command.

## Rights maintenance tool

`simetra rights-maintenance '<json>' [dir] --yes` writes one assignment
outside commands, in the database maintenance mode. It is a command line
tool only, not an MCP tool, and without `--yes` it does not connect. Connect
as the migrator that applied the plan (`SIMETRA_DATABASE_URL`): maintenance
mode works only for the login that owns the rights functions. The input has
one action:

- `{ "action": "firstGlobalAssignment", "user": "<uuid>", "role": "<role>" }`
  — the first global assignment of a new database. Once any global
  assignment exists, it fails with `maintenance.not-first`.
- `{ "action": "restoreGlobalFullAccess", "user": "<uuid>", "role": "<role>" }`
  — a global `fullAccess` holder when no effective one is left. Omit `role`
  when the project has exactly one assignable global `fullAccess` role.
- `{ "action": "tenantFullAccess", "scopeKind": "<scope kind>", "scope": "<uuid>", "user": "<uuid>", "role": "<role>", "member": { … } }`
  — the `fullAccess` owner of one scope without an effective holder. Use it
  for the first owner when an operator creates tenants (no `rootCreator`
  role), and for a tenant whose only holder became invalid. If the user is
  already a member, the member gets the role; do not pass `member` then.
  Otherwise the tool inserts a member row with the `member` values,
  attributes of your membership catalog that a command may insert. The tool
  sets the key, the scope and the user itself, and checks the references in
  `member` like a command does: the target must exist in the same scope.

The role must be `assignable`. For `tenantFullAccess` it is a `fullAccess`
role of exactly that scope kind. The tool refuses without writing and exits
with a non-zero code when:

- another `apply` or maintenance run holds the lock (`maintenance.busy`);
- the applied model is not the compiled one (`maintenance.model-mismatch`):
  run `plan` and `apply` first;
- the user, the scope or the role is unknown, or the role does not fit the
  action;
- the level already has an effective holder (`maintenance.holder-exists`);
- the user would not be an effective holder (`maintenance.not-effective`);
- a required member attribute has no value (`maintenance.member-required`);
- a reference in `member` (also an array `Ref` or a polymorphic pair) points
  to a missing row or a row of another scope (`maintenance.invalid-member`,
  with the `path` of the attribute).

`maintenance.refused` means that the database refused the write. Most often
the login is not the migrator. `maintenance.outcome-unknown` means that the
connection dropped after the write; run the tool again to see the state. The
rights journal records the write with no actor and the reason
`maintenance`. The tool is not verified through a connection pooler.

## Rights analysis

The database answers rights questions with the same rights functions the
policies use. `simetra.rights_mine()` returns the caller's own rights; any
user may call it. The other analysis functions disclose someone else's
rights, so they return rows only when the caller holds `administerRights` on
the role assignments catalog of the requested level (scope kind and scope,
or the global level with a zero uuid for both). Without that right they
return nothing, never an error:

- `simetra.rights_member(scope_kind, scope, member)` — the rights of a member
  of that scope, with their origin (`via` is `archetype` or `delta`). The
  member must belong to the scope; the global form takes a user id.
- `simetra.rights_who(action, object, scope_kind, scope)` — members of that
  scope whose roles grant the action on the object. It answers per scope or
  for the global level; it does not merge tenants.
- `simetra.rights_explain(object, row, user)` — one row per read policy of
  the object with `has_right` and `carrier_match`. A row is visible to the
  user when every `restrictive` row matches and at least one `permissive` row
  has both flags. It explains only rows the caller can read, and only for a
  user who belongs to the row's scope; an unknown row returns nothing. A
  `publicRead` row is the exception: any user gets its single public-read
  row, matching what row-level security shows.
  `carrier_match` is null when the carrier set comes from a verbatim
  function of yours and the user is not the caller. Register and constant
  rows are not explained.
- `simetra.rights_journal_of(scope_kind, scope, limit)` — the rights journal
  of that scope, newest first, at most 1000 rows.

These functions read claims, so they
return nothing in maintenance mode or without a session user. Build a client
rights snapshot from these functions and cache it by the rights cache key
above.

## Rights in the client: `useCan`

A screen asks whether to offer an action with `useCan(action, object,
{ scope })` from `simetra/data/react` (or `runtime.can` from `simetra/data`
outside React). `action` is a vocabulary word (`read`, `create`, `update`, …)
or the id of a custom action; `object` is `"<Kind>.<Name>"`. The answer comes
from the client rights snapshot: no request per question, and a mounted hook
keeps that one snapshot fresh.

`useCan` returns one of four strings (`CanAnswer`). Branch with
`matchState(answer, { … })` from `simetra/data`: the compiler names a missing
or extra handler.

| Answer                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                 | Host action                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `"allowed"`           | a grant of the action with the extent `any` acts in the scope (for an unscoped object, a global or every-user grant), or `publicRead` covers `read`                                                                                                                                                                                                                                                                                     | show the action, active                                                                        |
| `"denied"`            | the scope is not one of the user's scopes; for `read`, no read grant acts in the scope; for another action, the user has no grant of that action at all                                                                                                                                                                                                                                                                                 | hide the action                                                                                |
| `"awaiting-snapshot"` | the rights snapshot will decide and a `rights` read is in flight or scheduled: no snapshot yet, or the scope is inside a root exception window                                                                                                                                                                                                                                                                                          | show the action disabled with the reason "checking rights"; it settles on its own              |
| `"server-decides"`    | the snapshot cannot decide: the answer depends on the row (`own`, a dimension, a container), on a boundary the snapshot does not describe (any action on the users catalog, a scope kind whose set function is verbatim), a scoped object is asked without `scope`, the entry has no rights contract, there is no runtime, the runtime is closed, the catalog has no rights snapshot, or the retry budget of the snapshot read is spent | show the action, active: the database is the barrier, a refusal arrives as `command.forbidden` |

A register (`"InformationRegister.<Name>"`, `"AccumulationRegister.<Name>"`)
is asked about `"read"` and `"write"` by other rules than the table gives for
objects:

- `"denied"`: no grant row of that action can open a record of it (in the
  `scope` of the question, when the register is scoped and a scope is given).
  `publicRead` counts for `"read"` only. A register that `writeRecords` refuses
  is always `"denied"` for `"write"`.
- `"awaiting-snapshot"`: as above.
- `"server-decides"`: otherwise, never `"allowed"`: a grant for another
  dimension value looks the same, and the database refuses it.

`"write"` is the right of the modes `merge` and `replace`; a grant of `"append"`
alone is `"denied"` here. Any other action of a register, `"append"` too, is
always `"server-decides"`.

`awaiting-snapshot` lasts only while a `rights` read can still answer: a read
that succeeds gives `allowed` or `denied` from the snapshot, a spent retry
budget gives `server-decides`. With no subscriber and no read in flight there
is no read to wait for, so the answer is `server-decides`, never an endless
wait. A server render and the first hydration frame answer like a fresh client
(`awaiting-snapshot` where the snapshot decides), because the client asks for
`rights` right after hydration.

The answer is a hint for buttons, not protection: row-level security and the
commands are the barrier. A mounted `useCan` re-renders only when its answer
changes, and a server render answers from the same snapshot as the first
client frame. Pass `row` when you have it: the answer does not read it yet.

## Supported limits

Measured on one developer machine (PostgreSQL 17.6, local Supabase stack;
reads and rights commands 2026-11-05, carrier rows 2026-10-31); treat them as
orders of magnitude, not guarantees.

| Scenario                                               | Volume                                 | Time                                     |
| ------------------------------------------------------ | -------------------------------------- | ---------------------------------------- |
| Read a scoped table, dimension values per user         | 20,000 values, 120,000 rows            | list 0.57 s, point 18 ms                 |
| Read a scoped table, `fullAccess` holder in N scopes   | 100 / 500 / 2,000 scopes, 100,000 rows | list 0.05 / 0.2 / 1.2 s                  |
| Owner carrier change, tabular section fan-out          | 100,000 / 300,000 section rows         | 2.5 / 8.0 s                              |
| Carrier backfill plan step                             | 1,000,000 section rows                 | 36 s                                     |
| One rights command (assignment) in its own transaction | 11,000 assignments                     | 28 ms                                    |
| Rights commands in one transaction                     | 1,000 commands                         | 7.1 s                                    |
| Create a tenant with its creator, actor in N scopes    | 1 / 2,000 scopes                       | core 29 / 237 ms, `COMMIT` 30 ms / 5.8 s |

- A `fullAccess` holder costs about 0.6 ms per scope on a list read: up to
  about 1,500 scopes a read stays under a second. The scope count is data, so
  no compiler warning covers it.
- Split batch rights changes into transactions: one command takes about
  30 ms, while a thousand commands in one transaction take about 7 s.

## Who reads what

Rows are read through rights, not by default. In a project with at least one
role and a session user (a users catalog or a membership source):

- A table of a kind is read only through a role's `read` right on its object,
  at the extent of the grant (`any`, `own`, a dimension, in a container); its
  tabular sections and a register's movements and totals follow the object.
  `publicRead` as a string opens every row instead and needs no right. The
  conditional form `{ "role": "anon" | "authenticated", "published": true }`
  opens only rows that are published and not marked for deletion (the header
  and its tabular sections): it needs a catalog with commands, rights
  functions and a rights contract with `read`, keeps the read policies and the
  tenant boundary for everyone else, and adds the actions `publish` and
  `unpublish`; marking a row for deletion unpublishes it. Example:
  `"publicRead": { "role": "anon", "published": true }`. Any
  `publicRead` is an error (`rights.public-read-forbidden`) on the users catalog, a membership catalog
  and the rights system catalogs: for public profiles declare a separate
  catalog with the public fields and a reference to the users catalog.
- A scoped object is read only inside the reader's scopes, and only through a
  role assigned there: membership in a tenant without a role reads nothing.
- The users catalog, in a project with a membership catalog or a membership
  source, shows only yourself and the users of members of those of your scopes
  where you have `read` on the users catalog at extent `any`. A role of a scope
  opens that scope; a global role opens all your scopes. A session pinned to a
  scope is narrowed to it, also for a global role. `own` opens no other member.
  A command accepts a new or changed reference only to a user the caller sees
  (`command.invalid` otherwise): give a scope role whose holders pick colleagues
  in a record `read` on the users catalog at extent `any`.

Without any role (or without a session user: no users catalog and no
membership source) no right opens a row: only
`publicRead` objects are readable. `rights.scope-kind-unread` (a warning on
the scope kind in `project.meta.json`) says that no role reads any object of
that scope kind, so nobody will see their rows: grant `read` to a role or
declare one with `fullAccess`.

**Open self sign-up.** `"selfSignUp": true` in `project.meta.json` declares
that anyone may register, so whatever every signed-in user sees is open to
anyone. The warning `project.self-sign-up` then lists the objects with
`publicRead` `authenticated` and the grants of `everyUser` roles. List what you
open on purpose in `selfSignUpAccepted`, and the warning names only the rest;
a new object, action or wider form warns again:

```json
"selfSignUpAccepted": {
  "objects": [{ "object": { "kind": "Catalog", "name": "Country" } }],
  "grants": [
    {
      "role": { "kind": "Role", "name": "ClientOwner" },
      "object": { "kind": "Catalog", "name": "Client" },
      "actions": ["read", "update"],
      "extent": "own"
    }
  ]
}
```

`"published": true` on an object entry accepts only the published rows of the
conditional `publicRead`. The names are references: `rename` rewrites them, and
`delete` of an accepted object, role, custom action or dimension is refused
until the entry is removed. An entry that matches nothing open any more warns
with `project.self-sign-up-stale`: remove it, and accept the openness again
when it comes back.

## Who writes what

Kind tables are written **only by commands**: the write policies grant the
command role and nobody else.

- The **root row** of a command is checked against the right of the command's
  **own action** — the standard action (`create`, `update`, `delete`, `post`,
  …) or the custom action itself, not the actions it `requires` — and only
  through that action's DML (`create` inserts, `delete` deletes, the rest
  update).
- **Every other row** is checked against the right of the **natural action of
  its DML**, a fact of the kind (`create` for an insert, `update` for an
  update, `delete` for a delete; on an independent information register `append`
  for an insert and `write` for an update or a delete; `update` for both on a
  constant); a tabular-section row is checked against `update`
  of its owner. A DML with no natural action on that
  table is refused.
- An action without `tabularSections` does not write tabular sections. The
  transition columns (`posted`, the deletion mark) change only through `post`,
  `unpost` and `markDeletion`; `post` only sets `posted` and `unpost` only
  clears it, while `markDeletion` may set or clear the mark. A custom action is
  not a transition action and cannot name a transition column in its header
  effects (`rights.custom-action-effects`, reason `transitionColumn`).
- The ref key of a catalog, document or tabular-section row never changes —
  not in a command, not in application SQL, not in maintenance mode, and also
  in a project without rights (`42501` `command.forbidden`, detail `effect`,
  the key column). The scope column of a row cannot be changed by any command,
  and a tabular-section row cannot be moved to another owner;
  a custom action that names the key in its header effects is refused
  (`rights.custom-action-effects`, reason `immutableColumn`).
- A `beforeWrite` handler that, under a transition, changes another column makes
  the command fail. Put a computation done at posting into the command hook or
  into the effects of a custom action.
- Application SQL never writes a table of a kind and never changes the
  platform's session settings: `SKILL.md`, section "The SQL module: closed
  forms only", names the reference with those rules.

## Generated privileges

Privileges on what the platform owns are generated: `EXECUTE` on a declared
scope set function and on a subscription handler, and every grant on a kind's
tables. In debt SQL (a `CustomTable` or `PgEnum` module, the shared
`metadata/sql/`) a verbatim `GRANT`/`REVOKE` on them fails with
`sql.generated-grant` (a kind's own module rejects any). `simetra fix` removes
the statement (and its file, if left empty) only when every target belongs to
the platform; one that also names other objects you split by hand. A grant
on another overload of the same name is not affected.

## Platform roles

`simetra roles` prepares the cluster and needs a superuser that logs in as
itself. Give it through `--database-url-env <VAR>` (a variable other than the
owner's, so the superuser DSN is not the one `plan` and `apply` use). It needs
`project.meta.json` in the metadata directory and no other file; without it
nothing is created (`project.missing`). It creates the platform roles, the
application database owned by `simetra_owner`, `plpgsql_check` in that
database, and the sealed template database `simetra_template` that shadows and
proof copies are built from. The runtime login role `simetra_runtime`
(`LOGIN NOINHERIT`) is a member of `simetra_command`, `simetra_user` and
`simetra_anon`, each `WITH INHERIT FALSE, SET TRUE`. Running it again converges
the declared state and creates nothing: an existing role is only checked, with
one change — a missing membership of a login role in one of its parents is
added and named in the output, so run `roles` again after upgrading Simetra.

**Sort language.** `"sortLanguage": "uk"` in `project.meta.json` is the language
(BCP 47, `en-US` when absent) by which the database and the client sort and
compare text. `roles` creates the database and the template with it, so set it
before the first `roles`: the collation of a database cannot be altered. A
browser that has no collation for the language compares by its own one: the
order of fully loaded sets and `lt`/`gt` on the client may then differ from the
database, while `contains`, `startsWith`, rights and windowed lists (sorted by
the server) do not. Check the target browser in its console:
`Intl.Collator.supportedLocalesOf("uk")` returns an empty array when it has none.

The operator sets the login role's password; the platform keeps no secrets (the
one exception, a database on your machine, is `--dev-passwords` below).

For a database on your machine, `simetra roles --dev-passwords` (MCP input
`devPasswords: true`) also sets the password of each login role this run
creates (`simetra_owner`, `simetra_auth`, `simetra_runtime`,
`simetra_signals`) from `SIMETRA_OWNER_DEV_PASSWORD`,
`SIMETRA_AUTH_DEV_PASSWORD`, `SIMETRA_RUNTIME_DEV_PASSWORD` and
`SIMETRA_SIGNALS_DEV_PASSWORD` in the environment. A role that already exists
keeps its password. It refuses before anything is written when a variable is
missing or empty (`roles.dev-password-missing`) or when the database host is not
this machine — `localhost`, `127.0.0.0/8`, `::1` or a unix socket
(`roles.dev-passwords-remote`). On any other server set the passwords
yourself.

The identity provider's own roles get their grants here too: the role of the
platform owner receives `USAGE` on the `better_auth` schema and `TRIGGER` and
`REFERENCES` on `better_auth."user"`, so the provision triggers and the foreign
keys of the model can sit on the account table. Before the identity provider's
migration has created that table, the table grants are skipped and the output
says so; run `roles` again after the migration. The spec of the
profile has the role set and the reasons:
`docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §3.

Refusals, all raised before anything is written unless the hint says
otherwise:

- `roles.superuser-required` — the role is not a superuser, or its current
  role differs from the login role; connect as the superuser.
- `roles.unsafe-schema` — a schema in the database (`extensions`,
  `better_auth`) has an owner or content a superuser session must not trust;
  the hint lists what to fix by hand.
- `roles.unsafe-template` — `simetra_template` is owned by a non-superuser,
  accepts connections, or is closed without being marked as a template; drop
  it as a superuser and run `roles` again.
- `roles.database-owner` — the database belongs to another role than
  `simetra_owner`; fix the owner by hand or use a database `roles` creates.
- `roles.database-locale` — the database or `simetra_template` has another
  collation than `sortLanguage` of the project; `roles` never drops a database:
  set `sortLanguage` to the language of an ICU database, or dump, drop and restore
  it by hand around a new `roles` run (the template is only dropped).
- `roles.sort-language-unavailable` — the server has no ICU collation of
  exactly this `sortLanguage`; pick one from `pg_collation`
  (`collprovider = 'i'`), often the code without its region, that
  `Intl.Collator.supportedLocalesOf` of Node returns too.
- `roles.shared-cluster` — a Simetra login role has an explicit `CONNECT` on
  other databases; one cluster serves one application.
- `roles.extension-unavailable` — the server does not offer `plpgsql_check`
  in `pg_available_extensions`; install the extension's package on the
  database server (`postgresql-<major>-plpgsql-check` from PGDG) and run
  `roles` again. `apply` refuses the same way with
  `apply.extension-unavailable` before it locks any table when its plan checks
  function bodies with the extension and the server no longer offers it.
- `plan.owner-not-bypassrls` — the role of `plan`, `apply` or `rehearse` has
  neither `BYPASSRLS` nor superuser; run `ALTER ROLE <role> BYPASSRLS` as a
  superuser.
- `plan.database-locale` — the database sorts by another language than
  `sortLanguage` of the project; set the field to the language of an ICU
  database, or move the data into a database that `roles` creates.
- `plan.identity-table-missing` — the model needs provision triggers on the
  account table of the identity provider and the connected role cannot place
  them: reason `table` means the table does not exist yet (run the provider's
  migration first), reason `privilege` means the role lacks `USAGE` on its
  schema or `TRIGGER` on the table (run `roles` again as the superuser).
- `plan.identity-trigger-locked` — only the owner of the account
  table can remove or enable a provision trigger on it, and `plan` does not run
  as that owner: reason `removed` means the plan drops a trigger, reason
  `disabled` means it would enable a trigger that is disabled. Do the change by
  hand as the table owner.

`plan.platform-role-shape` with the violation `request-role:<role>` means an
API request role (such as `authenticated`) and a platform role are members of
each other in some form, even `ADMIN` alone; revoke that membership.

### Runtime login and anonymous sessions

The runtime refuses to start with `command.privileged-login` when its login
role reaches a power it must not hold, itself or through a membership; the
`reason` names the first fact found: `owner`, `superuser`, `bypassrls`,
`createrole`, `server-files`, `read-all-data`, `write-all-data`,
`database-owner` (the login owns the current database) or `provider-login`.
Use the
dedicated runtime login role `simetra_runtime`, not an owner, a superuser or a
provider login.

An anonymous session is a guest and reads as one. The identity data marks
anonymous sessions with a claim, so a session that has a subject but no
anonymous claim is refused with `command.unauthenticated`
before any database work: the claim must be present, `true` or `false`.

## Reading past row-level security

A `SECURITY DEFINER` function runs as its owner, the applying role, which
bypasses row-level security (`FORCE ROW LEVEL SECURITY` does not stop it).
One that a role of the API (or `PUBLIC`) may `EXECUTE` fails `compile` with
`sql.definer-caller-unchecked` in any `.sql` file, SQL debt included, whatever
it reads, until it names the check of its caller. Two ways out: link it to a
scope kind as its set function (or to an access dimension as its values
function), or declare its signature with the named check. A function open
by name only to an external role is a warning (`sql.definer-reads-rls`). After `introspect`
from scratch, set functions come back unlinked and fail this way until you
link them.

`sql.definer-reads-rls` (a warning) marks a view that reads a table under
row-level security as its owner, so the caller's policies do not apply, while
a role of the API (or `PUBLIC`) can read it:

- a view without `security_invoker` that someone may `SELECT`;
- a materialized view, which stores the rows its owner read at `REFRESH`.

The diagnostic lists the tables it found. Convert in this order of
preference:

1. Read through a right and a policy: let the caller read the kind's table
   itself, so the platform's policies decide, and make the unit
   `SECURITY INVOKER` (a view: `WITH (security_invoker = true)` in
   `CREATE VIEW`; a separate `ALTER VIEW` is not accepted in `.sql` files).
2. Write the operation as a command of the object or a TypeScript hook; a
   view may filter the rows with the rights functions.
3. If no API caller needs it, `REVOKE EXECUTE` (function) or `REVOKE SELECT`
   (view, materialized view) from `PUBLIC` and from each API role. A
   materialized view that serves callers is replaced by a view with
   `security_invoker`.

## Carrier copies

A tabular section cannot be read by the carriers of its owner without a
copy, and neither can an object whose carrier is a path. So the platform
keeps copies: every tabular section of an object with carriers gets a column
per carrier (named like the owner's column), and a path carrier gets a column
in the object row. The copies are written only by the platform:

- A value the client writes into a copy is replaced by the value of the
  source row; a request that changes only copies is a resave.
- When the source changes, the copies of dependent rows (and of their tabular
  sections) follow. This propagation is not a change of the row: it does not
  bump `version` or `updatedAt` and fires no subscription and no platform
  `BEFORE UPDATE` guard.
- The names are taken: an attribute under a copy's name is
  `rights.carrier-column-taken`; rename the attribute.
- A `beforeWrite` handler on such a table never assigns a copy or the column
  of the first path step (`subscription.handler-assigns-carrier`: assign them
  in the command hook) and never reads a copy as `NEW.<copy>`
  (`subscription.handler-reads-carrier`: on `INSERT` it may still hold the
  client's value); look the carrier up in the row the first step points to.
- On a table with copies the row mechanics are two triggers,
  `<table>_simetra_touch` on `INSERT` and `<table>_simetra_touch_update` on an
  `UPDATE` that changes the content, and a write subscription without
  `whenChanged` gets the pair `<physicalName>` (`UPDATE`, content changed)
  and `<physicalName>_insert` (`INSERT`), so propagation triggers neither.
- A new copy on a table that already has rows is filled by a plan step of
  origin `carriers` (class `dataStep`, no `--allow` needed) that runs right
  after the engine steps, in the same transaction: each row takes the value
  from the row its composite foreign key points to, and a row without a link
  gets `NULL`. The step holds `SHARE ROW EXCLUSIVE` on the table and on its
  source until the apply ends. Triggers stay on, and a copy-only change does
  not bump `version` or fire subscriptions.
- When a copy takes the place of a column that was not a copy (a removed
  attribute that still holds data, or an adopted column the promotion
  mapping left out), the step overwrites that data: it is class
  `destructive` and needs `--allow <step id>` like any other step that loses
  data. A copy column the plan itself creates is always filled, even if the
  last applied snapshot says the copy already exists (for example, an
  administrator dropped it by hand and the drift was accepted).
