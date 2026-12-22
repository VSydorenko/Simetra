---
name: simetra-adoption
description: "Use when bringing an existing live PostgreSQL database under Simetra metadata for the first time: `simetra introspect`, then `simetra diff` to prove they match. Not for everyday metadata edits (`simetra-metadata`)."
---

# Simetra adoption — introspect a live database, then diff

Covers: the scope (`--schemas`, `--tables`), the connection and shadow
database settings, exit codes, unrepresentable objects and non-empty results,
the route from a Supabase database to `postgres` (order, surface rules,
account import), and the first screen after adoption: one-line list and card
routes (`entityListRoute`, `entityCardRoute`).

Adoption is a one-time onboarding: the database already exists, and the
metadata is derived from it. `introspect` reads the database into metadata;
`diff` compares the database with the metadata through a throwaway shadow
database. Neither ever writes to the database. Run the CLI from the project root
as `pnpm exec simetra …`; every command defaults to `./metadata`. The same tools
are served by `simetra mcp` with the same input.

## The connection

- The connection string comes **only from the environment**: the variable
  `SIMETRA_DATABASE_URL`, or another one named with
  `--database-url-env <NAME>` (CLI and `simetra mcp`). Export it in the shell
  or the server's environment; never paste a connection string into a command,
  a file or a tool input. Output shows only `host:port/db`.
- Without the variable the call is refused with its name (exit 2).
- The target is only read, in short read-only transactions that leave no
  session state behind.
- `diff` builds the shadow database on the target's server, as a copy of the
  template `simetra_template` that `simetra roles` creates, so the connecting
  role needs `CREATEDB`. `roles` needs `metadata/project.meta.json` and a
  superuser; it refuses a database that `simetra_owner` does not own.
  `introspect` keeps that file, so write its `name`, `defaultSchema`,
  `sortLanguage` and `naming.attributeCase` as the project will have them.
- Roles are cluster infrastructure: they are not described in metadata, and
  grants to them are. A role the database grants to is assumed to exist.

## Steps

1. **Choose the scope.** A directory without `project.meta.json` needs
   `--schemas` (MCP: `schemas`); the first schema becomes the project's default
   schema. In an existing project the scope is the schemas of its metadata plus
   any named with `--schemas`. Provider schemas (`better_auth`, `agent_oauth`,
   `extensions`) are not introspected, and naming the platform's own schema `simetra` is refused. The project file is never rewritten: a `--project-name` or
   `--attribute-case` that differs from it is an error, not a silent override.
2. **Preview.** Run `introspect` with `--dry-run` (MCP: `dryRun: true`) and read
   the diagnostics.
3. **Unrepresentable objects are reported, not worked around.** When anything
   cannot be represented (an `EXCLUDE` constraint, an owner other than the
   session role, …), `introspect` writes nothing and the diagnostics name the
   object. Do not edit the database or the generated files to get past it;
   report the object to the owner.
4. **Introspect.** Run it without `--dry-run`. Tables become `CustomTable`,
   enum types `PgEnum`, everything else verbatim `.sql` files; ids of objects
   already described are kept, so a second run on an unchanged database
   changes nothing.
   The platform's row mechanics (`simetra.touch()`, its grants and the
   `<table>_simetra_touch` triggers calling it) are never written, even into
   a directory without metadata: the platform generates them. Another trigger
   that calls `simetra.touch()` is the table's own and is written.
   A foreign key to the table of an object of a kind is written by its key —
   `references: { object, key: "ref" }` or `key: "scopedRef"` for the
   in-tenant pair (scope column, key); a foreign key on other columns of such
   a table is unrepresentable.
5. **Diff.** Run `diff` on the same directory. **An empty diff right after
   introspect is the baseline; any non-empty result is a finding** — report it
   instead of editing the metadata until it disappears.
   The one expected exception: adopting from scratch a database that
   Simetra deployed shows the removal of each `<table>_simetra_touch`
   trigger, a step that needs a permission, because a kind table comes back
   as a `CustomTable` without the row mechanics (the adoption row of the
   system schema and users spec in the Simetra repository,
   `docs/superpowers/specs/2026-10-07-system-schema-users-design.md`).
6. **Narrow when reconciling part of the schema.** `--tables` (MCP: `tables`)
   narrows the plan, the differences and the diagnostics to the named tables
   (`schema.table` or `table`) together with their enum types and sequences;
   an unknown table is refused. A diagnostic that cannot be tied to a table
   (one about the whole schema, a function, a view) stays, so a narrowed run
   can still exit 1 because of an object outside the tables: judge the plan
   and the differences, not the exit code alone.

## Examples

A new project from the `app` schema:

```json simetra:introspect
{
  "schemas": ["app"],
  "project": { "name": "Shop", "attributeCase": "snake_case" }
}
```

Compare two tables of it:

```json simetra:diff
{ "tables": ["app.orders", "app.order_lines"] }
```

The same from a shell:

```sh
pnpm exec simetra introspect --schemas app --project-name Shop --dry-run
pnpm exec simetra introspect --schemas app --project-name Shop
pnpm exec simetra diff
pnpm exec simetra diff --tables app.orders,app.order_lines --format json
pnpm exec simetra diff --database-url-env STAGING_DATABASE_URL
```

## SQL debt

`introspect` also writes `metadata/sql-debt.json`: the verbatim SQL it could
not express through metadata (CustomTable and PgEnum modules, shared
`metadata/sql/`, statements a closed form does not accept).

- The list is a ratchet and only shrinks. `introspect` is the only writer and
  derives it from the database; `fix` removes stale entries (and repairs function
  declarations, see below); `compile`
  fails with `sql.debt-grows` on a debt unit that is not listed and with
  `sql.debt-stale` on an entry that is no longer debt. Without that, verbatim
  SQL would grow back unnoticed.
- Never edit the list by hand to get a green compile. Replace the statement
  with a property, an `EventSubscription` or a closed-shell function (see
  `simetra-metadata`), then run `fix`: it removes the entry that became stale.
- A project that already has a `sql/` folder but no list is seeded by running
  `introspect` again on the same directory.
- A named grant to a login that exists outside the project (an external writer)
  is a declaration in `sql/`, not debt: on a `CustomTable`, a view, a function
  with its signature, the sequence of a `CustomTable` column, or `USAGE` on an
  application schema. Do not write `EXECUTE` on a policy function or on
  `simetra.current_user_id()`: the platform derives it for a login named in `TO`
  of the policy. The login and `CONNECT` are an operator step. The forms and the
  trust level of such a login: the external-writer document in the `docs` folder
  of the app.
- Grant such a login from `sql/`, never by a script after `apply`: a grant the
  files do not declare is drift, the next apply revokes it, and a promotion
  refuses until the database equals the files (`plan.promotion-drift`). Before
  you `promote` a table, move its direct writers to commands: a declared write
  grant stops `promote` with `promote.write-path`.
- Debt is not a free pass. A function with DDL, a non-literal `EXECUTE`
  (partition maintenance, statistics through `EXECUTE format(…)`), a call of
  a function that executes SQL text, or a body in another language fails
  `compile` with `sql.function-body-statement`; SQL that writes a table of a
  kind fails with `sql.kind-table-verbatim`. Rewrite such a function with
  static SQL or remove it.

## SECURITY DEFINER functions

A `SECURITY DEFINER` function that an API role can execute is written next to
its `.sql` as a declaration (`<name>.functions.json`) with `callers` derived
from the database `EXECUTE` facts. The folder is then not clean yet, but the
errors are only of the repair class (`sql.declaration-check-missing`,
`sql.declaration-check-not-applied`, `sql.definer-caller-unchecked`), and
`introspect` writes it anyway. Bring it to a clean state in this order:

1. `declare-function` with `{function, callers, check}`: names the rights check
   the function applies (an object with rights, an action, at most one target
   parameter). An adopted `CustomTable` has no rights contract, so `promote` it
   into a Catalog or Document first. It replaces the record of that function and refuses when the
   result would add any other error. A function that already has a platform
   form (a scope kind set function, a dimension values function, a subscription
   handler) is refused.
2. `fix`: inserts a `PERFORM simetra.rights_require` (or `rights_require_scope`) call as the first
   statement of the body from the declared `check`. It only inserts into a
   `plpgsql` body without `DECLARE` and `EXCEPTION` and without any guard call;
   in any other body write the guard yourself. In the same run `fix` also cuts
   verbatim `GRANT EXECUTE` statements and `ALTER DEFAULT PRIVILEGES … ON FUNCTIONS`
   that contradict the platform, and removes the declaration of a function that
   became a platform form, unless that would widen `EXECUTE`: then the record
   stays and a warning names the roles a person must decide on. `fix` never
   widens `EXECUTE`.
3. `compile` must show no errors; then `plan` and `apply`. The next `plan` is
   empty.

`explain` with `{function: {schema?, name}}` shows callers, the roles that get
`EXECUTE`, and whether the check is applied.

## Adopted triggers

An adopted trigger stays verbatim debt while its table is a `CustomTable`.
When `promote` turns the table into a kind, a trigger gets the
class `platform` only when the kind replaces it, and `plan` refuses
(`plan.platform-replacement-missing`) otherwise:

- `moddatetime` fired `BEFORE UPDATE … FOR EACH ROW` on the column that becomes
  `updatedAt` → the row mechanics (`<table>_simetra_touch`). The mechanics also
  fires on insert, which only makes the date and the version right there too.
- A trigger calling the same handler with the same timing, level and events →
  an `EventSubscription` with that handler (see `simetra-metadata`), but only
  when the handler only checks and assigns `NEW`. A handler that writes a
  table, runs `EXECUTE` or calls a function that writes is refused
  (`sql.head-not-allowed`): move the write into a command or a TypeScript
  hook first, or keep the table a `CustomTable`.
- `INSERT OR UPDATE OF <columns>` → a subscription with `whenChanged` on the
  same columns. The plan warns (`plan.update-of-narrowed`): the subscription
  fires only when a value actually changes, not on every `UPDATE` that sets
  the column.
- A trigger on `UPDATE` alone has no replacement: a write subscription fires
  on insert too. Give it the class `removed` (the plan then needs the
  `remove:` permission) and let the subscription's handler check `TG_OP`.
- A foreign hand-written numbering trigger or default still has no
  trigger-level replacement. The replacement is a `Numerator` / `numbering`
  on the object after promotion: the plan registers the existing numbers and
  seeds the counter. The platform's own numbering triggers are recognised by
  form. Until then keep the table a `CustomTable`, or remove the trigger with
  the permission and accept that the number is no longer filled.
- Anything else — another `WHEN`, other events, trigger arguments, another
  function — has no replacement either.
- A foreign trigger on a provider table (`better_auth.user`) that holds the name of
  a generated one → `plan` refuses with `plan.provider-trigger-taken`, or with
  `engine.shadow-load-failed` "trigger … already exists" when the trigger's
  function lives in the provider schema. Rename or drop the existing trigger;
  for a subscription, another `physicalName` also works. Introspecting the
  trigger does not help: it becomes a debt unit, and a subscription with the
  same name is then a duplicate (`sql.unit-duplicate`).

## Exit codes

| Code | `introspect`                          | `diff`                            |
| ---- | ------------------------------------- | --------------------------------- |
| `0`  | written (or previewed) without errors | the database matches the metadata |
| `1`  | error diagnostics, nothing written    | differences or error diagnostics  |
| `2`  | the call was refused                  | the call was refused              |

- Refused (exit 2; MCP `isError` without diagnostics): no connection variable,
  an unreachable database, a failed login, a missing database or privilege, a
  bad flag or input. Fix the connection or the call and rerun.
- A failure during the database work itself is the diagnostic
  `database.failed` with its SQLSTATE (exit 1; MCP `isError`). The driver's
  text is withheld because it may carry credentials.
- `--format json` (MCP `structuredContent`) carries the plan, the differences
  and the diagnostics as data.
- `diff` also reports `applyState`: `absent` while the database holds none of
  the platform's apply state (the first `apply` creates it, so it is not a
  difference), `present` otherwise.

## Adopting a Supabase database on `postgres`

A Supabase application moves to `postgres` in a fixed order.
Steps 1–3 are the database setup (`pnpm db:setup` of the template
does them for a development database); a surface outside the table below is
refused by the compiler or `introspect`, not worked around.

1. Write `metadata/project.meta.json` with `sortLanguage` (the language by which
   the application sorts text; `en-US` when absent), then `simetra roles`, as a
   superuser. `roles` creates the database with that language, and it cannot be
   changed later without a dump and a restore.
2. The Better Auth migration, as `simetra_auth`.
3. `simetra roles` again (grants of the owner on `better_auth."user"`).
4. `plan` → `apply` of the metadata with only `project.meta.json` and the
   "Users" catalog: `current_user_id()` and the provisioning triggers are
   generated only together with the "Users" layer.
5. Import the accounts (below), as `simetra_auth`: the provisioning trigger
   creates the "Users" rows with the same UUIDs.
6. The application schema from the dump, rewritten by the table below, as
   `simetra_owner`; the data after it.
7. `introspect`, then `diff`. On a clean adoption `diff` shows one difference:
   the replacement of the view `simetra.kind_labels` (the registry in the
   database still knows only "Users").
8. `apply` closes it; a second `diff` is empty and the adoption is complete.

| Supabase surface | Rule |
| --- | --- |
| `auth.users` | accounts move by the import below; the dump holds no `auth.*` rows |
| foreign key to `auth.users` | to the "Users" key with `ON DELETE NO ACTION` (or `RESTRICT`); `CASCADE` and `SET NULL` do not carry over: a "Users" row is never deleted |
| foreign key to `better_auth."user"` | never written |
| reading `auth.users` in application SQL | none: the owner has no `SELECT` on `better_auth."user"`; keep the field SQL needs (email) in a column or attribute of your own |
| `auth.uid()` | `(select simetra.current_user_id())`; a bare call in a function parameter `DEFAULT`, where Postgres allows no subquery |
| `auth.jwt()` | no counterpart: claims are only `sub` and `is_anonymous`; custom claims move into application data |
| `auth.role()` | `'authenticated'` → `(select simetra.current_user_id()) IS NOT NULL`; `'anon'` → `(select simetra.current_user_id()) IS NULL`; `'service_role'` has no counterpart, drop the branch (the operator's server login bypasses RLS). `current_user_id() IS NULL` never replaces a `service_role` check: it is true for a guest, an anonymous session and the operator login |
| policy helper with a user parameter | dropped: it is an oracle of other people's rights |
| policy helper with a tenant or resource parameter | a set function without parameters and the atom `<key> IN (SELECT f())`; a "resource + action" pair — a function that narrows the reading one (below) |
| `service_role`, PostgREST, `.rpc()` | external clients of the operator: a server-only login with `BYPASSRLS`; grants to the Supabase roles and `TO service_role` policies do not carry over |
| grants to `anon` / `authenticated` | to `simetra_anon` / `simetra_user`, only `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `ALTER DEFAULT PRIVILEGES` | do not carry over |
| Storage, Realtime (broadcast triggers, publication), Vault | not on this route: remove them; files and signals come after promotion |
| Supabase extensions (`pg_cron`, `supabase_vault`, `pgtap`, `hypopg`, `index_advisor`, `pg_stat_statements`) | do not carry over |
| `OWNER TO` in the dump | removed: the owner is the session role `simetra_owner` |

**"Resource + action" helpers.** Write one reading function per container
table and one function per pair that narrows it. Only the reading function
stands in the read policy of the container. A pair function gets `EXECUTE`
because its `WHERE` has the top-level conjunct
`<container key> IN (SELECT <reading function>())` (not under `OR`, not in
`ON`, not over another column):

```sql
-- both: RETURNS SETOF uuid, LANGUAGE sql STABLE SECURITY DEFINER,
-- SET search_path = '' and the pinned head settings
-- my_teams(): the reading function, its output is the key of teams
SELECT t.id FROM app.teams t JOIN app.members m ON m.team_id = t.id
WHERE m.user_id = (SELECT simetra.current_user_id())
-- teams_invoice_create(): narrows my_teams()
SELECT t.id FROM app.teams t
JOIN app.members m ON m.team_id = t.id
JOIN app.role_permissions p ON p.role_id = m.role_id
WHERE m.user_id = (SELECT simetra.current_user_id())
  AND t.id IN (SELECT app.my_teams())
  AND p.resource = 'invoice' AND p.action = 'create'

CREATE POLICY teams_read ON app.teams FOR SELECT TO simetra_user
  USING (id IN (SELECT app.my_teams()));
CREATE POLICY invoices_insert ON app.invoices FOR INSERT TO simetra_user
  WITH CHECK (team_id IN (SELECT app.teams_invoice_create()));
```

The role also needs table-level `SELECT` on the container and `USAGE` on its
schema, in verbatim grants.

`team_id` is a reference column: it has exactly one single-column foreign key,
onto the key of the container. A composite key through it, such as
`(team_id, parent_id)` onto `(team_id, id)`, does not matter.

**Check the author together with the tenant.** An atom over an author column
(`author_id IN (SELECT <my memberships>())`) alone passes a row of tenant A
whose author is the actor's membership in tenant B. The compiler does not
report it. Beside the single-column key of `author_id` add a composite foreign
key `(team_id, author_id)` onto `(team_id, id)` of the membership table. It
needs a `UNIQUE (team_id, id)` there and `NOT NULL` on `team_id`: a `NULL`
column switches the check off.

A Supabase session function (such as `auth.uid()`) in an expression, a function
head or a function body fails `compile` with
`sql.provider-function-foreign`: use `current_user_id()` as in the table.

Deleting an account (`auth.admin.deleteUser`) becomes deleting the Better Auth
account: the user row stays and turns invalid, and the data that references it
stays.

### Account import

Select the accounts from the old database, as a role that can read
`auth.users`. The query names only the fields of `ImportedAccount`; anonymous
accounts are not selected, so delete data rows that reference an anonymous
account before step 6. An account without an email stays in the result with
`email: null`: the import refuses the file (`accounts.file-invalid`) and the
decision is the operator's.

```bash
psql "$OLD_DATABASE_URL" -At -c "
SELECT json_build_object(
  'id', id,
  'email', lower(email),
  'name', coalesce(raw_user_meta_data->>'full_name', raw_user_meta_data->>'name'),
  'emailVerified', email_confirmed_at IS NOT NULL,
  'createdAt', created_at,
  'deleted', deleted_at IS NOT NULL OR coalesce(banned_until > now(), false)
)
FROM auth.users
WHERE NOT is_anonymous" > accounts.jsonl
```

The file is JSON Lines, one `ImportedAccount` object per line, with exactly
these fields and no others (`id` UUID, `email`, `name` string or `null`,
`emailVerified`, `createdAt` ISO 8601 or `null`, `deleted`). A password hash,
phone or provider metadata is refused, not ignored.

**The file holds personal data. Never commit it; delete it after the import.**

Import it from the application checkout, with the DSN of `simetra_auth` in the
environment:

```bash
SIMETRA_AUTH_DATABASE_URL=… pnpm accounts:import --file accounts.jsonl
```

The script runs `simetra accounts-import --file <file> --auth <module>`; the
module exports `openAccountAuth(databaseUrl)` and returns the application's
Better Auth instance as `{ auth, close }` (`account-auth.mjs` among the template scripts). The
command prints the target host and database before it writes: check them, a
missing variable falls back to `.env.dev`. The checks run before the first
write (all or nothing): the codes are `accounts.file-invalid`,
`accounts.id-not-accepted`, `accounts.duplicate`,
`accounts.provisioning-missing` (do step 4 first), `accounts.auth-pool`,
`accounts.email-taken`, `accounts.id-taken`; a row whose user is already
invalid in "Users" fails with `accounts.user-invalid`. Messages carry the row
number and the `id`, never the email. A rerun of the same file is safe: rows
already written are reported as `present`. No password is written.

### First sign-in of an imported user

- **Without a mail transport** the only way in is Google with implicit
  linking: the email from Google must be verified and the imported account's
  `emailVerified` must be `true`. A user in the report's `unverified` list
  cannot sign in this way.
- **The email code** works only when the host has a mail transport.
- Social sign-in never creates a user for an unknown email when sign-up is
  closed, and a second account of the same provider is never linked to a user
  (`oauth_provider_already_linked`).

## First screen: one-line routes

After adoption, an object gets a standard list and card screen from one line
per route in the template app (`src/routes/`). `entity` is the descriptor the
app exports for the object (`Client` in the example); the route files stay
under TanStack Router's file naming:

```ts
// src/routes/clients/index.tsx
export const Route = createFileRoute("/clients/")(entityListRoute(Client))

// src/routes/clients/$id.tsx
export const Route = createFileRoute("/clients/$id")(entityCardRoute(Client))
```

- Both helpers come from `simetra/shell`. The list route preloads the list
  view and renders `ListHost`; the card route preloads the card and its
  tabular sections for the `id` path parameter and renders `CardHost`. Both
  set `ssr: true`, so the first paint already carries the user's own rows.
- `entityListRoute(entity, { orderBy, include })` takes optional `orderBy`
  (for example `[{ attribute: "description", direction: "asc" }]`) and
  `include` references.
- Do not add a data-fetching loader, a query or a store by hand: the data
  runtime of the request is already in the router context, and the route
  helpers use it.
- The card edits header attributes only; creating rows and editing tabular
  sections are not part of these routes.
