---
name: simetra-metadata
description: "Use when you create, change, validate or explain Simetra metadata (a `metadata/` directory) with the `simetra` tools: compile, explain, fix, edit, diff, plan, apply, MCP — or when a pre-commit or CI metadata check fails."
---

# Simetra metadata — compile, explain, fix, create, add, rename, delete, promote, introspect, diff, plan, apply

Covers: a compiler diagnostic (`file:line:col`, `--format json`);
the compiled picture of an object; missing ids and `physicalName`; creating,
adding, renaming, deleting elements and promoting an adopted table through
checked operations; `diff`, `plan`, `apply`; `simetra mcp` (`--read-only`),
including application data of the development database as a user
(`data-read`, `data-command`). For bringing an existing database under
metadata (`introspect`), use `simetra-adoption`.

The tools are one catalog served by the command line and by the MCP server,
with the same tool names and the same input in both. Run the CLI
from the project root as `pnpm exec simetra …` (or `node_modules/.bin/simetra …`).
Every command defaults to `./metadata`.

This skill covers how to use the tools. What the metadata model means is
described by the schemas in `node_modules/simetra/schemas/` and by the
diagnostics themselves.

## Which tool when

| Task                                                                                                                                      | Tool                 | CLI                                                                    | MCP call                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------- |
| Is the metadata accepted by the compiler?                                                                                                 | `compile`            | `simetra compile [dirs...]`                                            | `compile` with `{}`                                   |
| What does the compiler derive for one object (tables, columns, keys, queries)?                                                            | `explain`            | `simetra explain <Kind>.<Name> [dir]`                                  | `explain` with `{kind, name}`                         |
| New elements miss `id` / `physicalName` / `kindLabel`                                                                                     | `fix`                | `simetra fix [dir]`                                                    | `fix` with `{}`                                       |
| New object                                                                                                                                | `create`             | `simetra create '<json>' [dir]`                                        | `create` with `{kind, name, data?}`                   |
| New element in a collection of an object or of the project root                                                                           | `add`                | `simetra add '<json>' [dir]`                                           | `add` with `{target, collection, element}`            |
| Declare who may execute a SQL function and which rights check it applies                                                                  | `declare-function`   | `simetra declare-function '<json>' [dir]`                              | `declare-function` with `{function, callers, check?}` |
| Rename an object or a nested element                                                                                                      | `rename`             | `simetra rename '<json>' [dir]`                                        | `rename` with `{target, newName}`                     |
| Remove an object or a nested element                                                                                                      | `delete`             | `simetra delete '<json>' [dir] --yes`                                  | `delete` with `{target, confirm}`                     |
| Turn an adopted `CustomTable` into a Catalog, Document or InformationRegister                                                             | `promote`            | `simetra promote <json\|-> [dir]`                                      | `promote` with `{target, into, columns, …}`           |
| Read a live database into metadata                                                                                                        | `introspect`         | `simetra introspect [dir] --schemas a,b`                               | `introspect` with `{schemas?, project?}`              |
| Does the database match the metadata?                                                                                                     | `diff`               | `simetra diff [dir] --tables a,b`                                      | `diff` with `{tables?}`                               |
| Plan bringing the database to the metadata (writes `plans/…plan.json`)                                                                    | `plan`               | `simetra plan [dir]`                                                   | `plan` with `{}`                                      |
| Apply a reviewed plan to the database                                                                                                     | `apply`              | `simetra apply <plan> [dir] --plan-hash <hex> --yes`                   | `apply` with `{plan, planHash, allow?, confirm}`      |
| Create the platform's cluster roles once per server (before the first `plan`); reads the project file                                     | `roles`              | `simetra roles`                                                        | `roles` with `{}`                                     |
| Restore rights access outside commands: the first global assignment, a global or tenant `fullAccess` owner nobody holds (as the migrator) | `rights-maintenance` | `simetra rights-maintenance '<json>' [dir] --yes`                      | not available: command line only                      |
| Generate the Centrifugo config of the project's signals (no secret in it)                                                                 | `signals-config`     | `simetra signals-config '<json>' [dir]`                                | `signals-config` with `{origin, issuer, jwksUrl}`     |
| Read application data of the development database as a user, with that user's rights                                                      | `data-read`          | `simetra data-read '<json>' [dir] --data-url-env <VAR> --as <uuid>`    | `data-read` with `{query}`                            |
| Change application data of the development database as a user (seed test data, reproduce a bug)                                           | `data-command`       | `simetra data-command '<json>' [dir] --data-url-env <VAR> --as <uuid>` | `data-command` with `{operations}`                    |

`fix`, `create`, `add`, `declare-function`, `rename`, `delete`, `promote`, `introspect` change files;
`plan` writes only its plan file; others only read files. `introspect`, `diff`,
`plan` read the database; `apply`, `roles`, `rights-maintenance` write to it.

## Examples

Create an object (ids and physical names are assigned for you):

```json simetra:create
{ "kind": "Catalog", "name": "Currency" }
```

Add an attribute to it:

```json simetra:add
{
  "target": { "kind": "Catalog", "name": "Currency" },
  "collection": "attributes",
  "element": { "name": "symbol", "type": "String", "length": 5 }
}
```

Rename it; references are rewritten, `physicalName` stays:

```json simetra:rename
{
  "target": { "kind": "Catalog", "name": "Currency", "element": ["symbol"] },
  "newName": "sign"
}
```

Preview a deletion without writing and without confirmation:

```json simetra:delete
{
  "target": { "kind": "Catalog", "name": "Currency", "element": ["sign"] },
  "dryRun": true
}
```

Promote an adopted `CustomTable` into a Catalog from a complete one-off
mapping (every column of the table is named; the call is dry-runnable like any
mutation, and its response carries the promotion record). `promote` also
writes the record to `plans/<objectId>.promotion.json`: commit it with the
metadata, since `plan` refuses a promotion without it
(`plan.promotion-record-missing`).

```json simetra:promote
{
  "target": { "name": "Tag" },
  "into": { "kind": "Catalog", "name": "Tag", "data": { "numbering": false } },
  "columns": {
    "id": { "to": "standard", "name": "ref" },
    "name": { "to": "standard", "name": "description" }
  }
}
```

Filling a `promote` mapping (the schema says what the fields are; a refusal
says why a mapping is wrong, so read its diagnostics):

- `columns` names every column of the adopted table by its logical name, with
  one fate: `{to: "standard", name}` (canonical camelCase name of a standard
  attribute: `ref`, `description`, `deletionMark`, `parent`, `owner`, `number`,
  `date`, ... whatever the project's attribute case), `{to: "scope"}` (the
  scope carrier), `{to: "attribute", element: {name, ...}}` (an own attribute;
  `collection` is `dimensions` or `resources` only in registers) or
  `{to: "retire"}`. An element carries no `id` or `physicalName`.
- `into.data` holds the kind's settings (for example `numbering`); name, kind,
  schema, scope, ids and physical names come from the table and the operation
  and are refused in the input. `tabularSections` lists further adopted tables
  with their own `columns`.
- `fill` computes a target column: one that no column carries, or a mapped
  target whose source allows NULL while the target is NOT NULL. On a mapped
  target, `coalesce(<its source column>, <value>)` keeps the existing values
  and fills only the NULLs (transaction time such as `now()` is allowed in
  `<value>`); any other expression rewrites the existing values (step kind
  `repair`), which must be deterministic. A `fill` step addresses a tabular
  section table through `table`. Its `expression` is written in the old
  physical names and runs before the renames; a model function is called
  schema-qualified.
- `conversions` gives a class (`platform`, `property`, `rowRule`, `metadata`,
  `applicationCode`, `removed`) to each adopted element the kind does not take
  over: the identity of every SQL unit of the adopted tables' modules except a
  function in the closed shell, and of every unit elsewhere whose target is a
  promoted table; `<CustomTable>#uniques|checks|indexes/<name or index>`;
  `<CustomTable>#default/<column>` (the default of a column mapped to an own
  attribute without `defaultValue`); `<CustomTable>#comment` and
  `<CustomTable>#comment/<column>` (a comment the kind has no place for; only
  `removed`). A refusal names each element still missing a class.
- A class must be true of the desired state: `property` is accepted only when
  the kind recreates the element equivalently
  (`promote.property-not-equivalent`; a DEFERRABLE attribute, for one, cannot be
  `property`), and `platform` only when the desired state holds the replacement
  mechanism (`plan.platform-replacement-missing`, raised by `plan`, which then
  writes no plan). `plan` checks `property` again against the desired state:
  a record, a later metadata change or a hand edit whose element the kind no
  longer recreates equivalently is refused (`plan.property-not-reproduced`).
  When refused, classify the element `removed` (the plan then needs the
  `remove:` permission) or keep the table a `CustomTable`; for
  `plan.property-not-reproduced`, alternatively make the kind recreate the
  element equivalently.
- Before promoting, check whether server code reads or writes the table with
  a login of its own. If it does, do not promote the table: a table of a kind
  takes no grant of yours (`sql.generated-grant`), so the code loses access;
  keep the table a `CustomTable` until platform commands exist.
- Closed-shell query functions move to the kind's module; functions reading
  the promoted tables are rewritten in place. Other SQL that reads or writes
  them is refused (`promote.debt-writes-table`): rewrite or drop it first.
  Incoming cascades become `restrict`: `references/sql-trust-boundary.md`.
- `sharedFunctions` lists identities of those module functions that move to
  `sql/<schema>/<function>.sql` instead; `consumerLabels` the values by which
  the consumer's data encodes the object (the record's `labelTranslation`
  maps them to the kind label and lists the polymorphic `_type` columns that
  hold them).

The same calls from a shell. A mutation takes its JSON as an argument, as
`--input`, or as `-` for stdin:

```sh
pnpm exec simetra compile
pnpm exec simetra explain Catalog.Currency
pnpm exec simetra create '{"kind":"Catalog","name":"Currency"}' --dry-run
pnpm exec simetra delete --input '{"target":{"kind":"Catalog","name":"Currency"}}' --yes
pnpm exec simetra diff
pnpm exec simetra plan
pnpm exec simetra apply plans/initial-3f2a9c1b7d4e.plan.json --plan-hash <hex> --allow s2 --yes
```

An input that does not match the tool's schema is refused with the path of the
offending field (for example `target.kind`); nothing is written.

## Reading the result

- Exit code: `0` ok (warnings allowed), `1` the result has error diagnostics
  (this includes refused operations such as `operation.delete-referenced`)
  or, for `diff`, differences or errors — `0` from `diff` means the database
  matches the metadata, `2` the call itself was refused: input that does not match
  the tool's schema (bad JSON, unknown field), a missing `--yes`, a usage or I/O
  error (bad flag, missing directory) or an unknown `explain` target. In MCP the
  same cases are `isError`, with diagnostics for the exit-1 ones.
- Text diagnostics look like `path/File.meta.json:LINE:COL severity code message`.
  A diagnostic without a position (the input as a whole, a missing file) has no
  `LINE:COL`. The code (`file.kind-mismatch`, …) is the stable handle; do not
  match on message text.
- `--format json` carries the same diagnostics as data; use it when a program,
  not a human, reads the output.
- Start from the first error: one root cause often produces several follow-ups.
- Artifacts (`snapshot.json`, `desired-state.sql`, `entities.d.ts`,
  `interface-names.d.ts`, `object-forms.ts`, `object-modules.server.ts`,
  `runtime-catalog.json`, `client-catalog.json`) are written only with
  `compile --out <dir>`, and `--out` takes one metadata directory per run.

## Mutations are checked, never raw

- A mutation writes files **only when the result compiles without errors**. In a
  folder with only repair-class errors (`introspect` leaves them) `create`, `add`
  and `promote` write too if they add none: `ok: false`, `written: true`.
- Any other error in the current metadata refuses them, and any error refuses
  `rename` and `delete` (`operation.input-invalid`): run `fix` or repair it first.
- `--dry-run` (MCP: `dryRun: true`) reports the changes without writing. Use it first.
- `delete` is destructive: it needs `--yes` (MCP: `confirm: true`) and is refused
  while anything references the target: the result then carries
  `operation.delete-referenced` listing every reference (exit 1, nothing
  written). A dry run needs no confirmation; it reports `would write <file>` for
  a file that changes and `would delete <file>` only for a file that is removed.
- Rename never changes `physicalName` or `kindLabel` (no DDL). Do not edit ids,
  `physicalName` or `kindLabel` of existing elements by hand: they are assigned
  once (by `fix`, `create`, `add`), and in a Git repository `compile` checks
  them, together with an object's PG schema, against `HEAD`
  or the common ancestor of `--base` (`identity.assigned-once-changed`). Outside Git that check is skipped with a warning.
- Never pass an `id` to `create` or `add`: ids are assigned by the operation, and
  an input carrying one gets `operation.input-invalid` (exit 1, nothing written).

## Declare, don't write SQL

A rule the platform can derive is a metadata property, not a `.sql` statement.
`node_modules/simetra/schemas/` describes each; some are listed below.

Attribute properties (an element of `attributes`):

- `defaultValue`: `{ "fill": "now" | "today" | "newUuid" }` on a scalar of the
  matching type, `{ "empty": true }` on an array (`"array": true`), or
  `{ "empty": "object" | "array" }` on a scalar `Json`.
- `unique`: `true`, or `"ignoreCase"` on a scalar String or Text; never on a field of an independent
  information register (`register.field-unique`: its record key is the scope, the dimensions and the period; several values per day, a change of `periodicity`, writing records from code (`write`) and from a screen (`writeRecords`): `references/information-registers.md`). `uniqueWithin`: `"owner"` or `"parent"`,
  only on a catalog's own attributes and only when the catalog has owners or a
  hierarchy. Write no cycle check: the database rejects a `parent` cycle from any writer; a `parent` change needs `READ COMMITTED`.
- Numbers (scalar only): `nonNegative`, `positive`, `minValue`, `maxValue`. Column totals: `references/section-totals.md`.
- Strings and text (scalar only): `minLength`, `pattern`. The pattern must
  mean the same in JavaScript and Postgres: no named groups, `\p{}`, `\k<>`,
  `\b`, `\B`, `\x`, `\u{}` or inline flag groups such as `(?i:…)`. Write a
  character as itself or as `\uXXXX`.
- A state of a record is a `Ref` to an `Enumeration`; `tone` of a value: `references/enumeration-values.md`.
- `personalData: true` marks personal data (a name, a phone, an address):
  anonymization sets it to `NULL`, so it cannot also be `required`.
- `choice`: narrows a `Ref` field by the record: `references/reference-choice.md`.
- `load`: `"lazy"` keeps a heavy value (a file, a long body) out of list
  reads; a card read still returns it. `maxBytes` caps what a command may
  write to a `Text`, `Json`, `Bytes` or array value; raise it for a long
  `Text`. Details of both, the response budget and its compiler errors:
  `references/attribute-load-and-size.md`.

Object properties:

- `indexes` on a Catalog, a Document and their tabular sections: a list of composite indexes, each `{ "attributes": [name | { "name": …, "order": "desc" }] }`; like `indexed`, a list-order index: `references/list-order-indexes.md`.
- `descriptionRequired` on a Catalog: whether a command must give a non-blank `description`; the default and when to set `false`: `references/required-description.md`.
- `search`: fields and mode of the object's search: `references/search-fields.md`.
- `publicRead`: `"authenticated"` or `"anon"` on kinds with row-level security, or the conditional form `{ "role": …, "published": true }` that opens only published rows: `references/people-and-rights.md` § "Who reads what".

An attribute with properties, added through the tool:

```json simetra:add
{
  "target": { "kind": "Catalog", "name": "Currency" },
  "collection": "attributes",
  "element": {
    "name": "isoCode",
    "type": "String",
    "length": 3,
    "unique": "ignoreCase",
    "minLength": 3
  }
}
```

An event subscription is a file in `event-subscriptions/`, created with `create`
(kind `EventSubscription`): `sources` (refs `{ kind, name }` or
`{ "providerTable": "<schema>.<table>" }`), `event` (`beforeWrite`, `onWrite`,
`beforeDelete`, `onDelete`), optional `whenChanged` (attribute names, write
events only) and `handler` (`{ schema?, name }`, a no-argument function that
`RETURNS trigger`, in the closed shell below). The platform generates its
`FOR EACH ROW` triggers, named after `physicalName`, on every source: `before*`
is `BEFORE`, `on*` is `AFTER`, `*Write` is `INSERT OR UPDATE`, `*Delete` is
`DELETE`. With `whenChanged`, `<physicalName>` fires on an `UPDATE` that changes
a listed column (`IS DISTINCT FROM`), `<physicalName>_insert` on every `INSERT`;
on a table with carrier copies (below) a subscription without `whenChanged`
gets the same pair, its `UPDATE` trigger firing on a content change only.
No event is insert-only; `TG_OP` tells insert from update. The same events as
TypeScript hooks of a command (object modules), values the server fills into a form (`filling`), a document created from another (`basedOn`) and the price on the date of a document (`ctx.at`): `references/object-modules.md`.

Catalogs and Documents get the row mechanics trigger `<table>_simetra_touch`
(the single platform function `simetra.touch()`): `version` comes from the
sequence `simetra.row_version` (an update: at least old version plus 1), `updatedAt` is `now()`, whatever
the client writes; on a table with carrier copies the update is `<table>_simetra_touch_update`,
firing on a content change only. Never maintain them (`moddatetime`) or list
them in `whenChanged`. A `beforeWrite` handler never assigns `NEW.updated_at`
or `NEW.version`, never a column of a transition (`posted`, `posted_at`,
`posted_by_id`, `deletion_mark`, `published`: only its action writes it) and never replaces the row (`NEW := …`, `SELECT … INTO NEW`):
it returns `NEW`, or `NULL` to skip the write, never `OLD` or a copy of the row. On a Document it may see `NEW.date` empty (a platform trigger gives the time, in no guaranteed order): read the moment in `onWrite`.
On an independent information register it assigns only resources and attributes,
never the scope, a dimension or the period
(`subscription.handler-assigns-record-key`). The scope of a row and movements of a
register with a recorder: `references/sql-trust-boundary.md`.

## Folders and the deletion mark on subordinate rows

`"hierarchyType": "FoldersAndItems"`: a folder has only standard attributes and stays a folder; the rules, rights and `plan.folder-*`: `references/folders.md`.
`markDeletion` of a group or an owner also marks or unmarks its subordinate rows (`hierarchyType`, `owners`). Which rows, the diagnostics
(`catalog.owner-cycle`, `catalog.subordinate-unmarkable`) and the refusals (`subordinate`, `subordinates-too-many`): `references/deletion-mark.md`.

## Users, membership and rights

People are platform data, not tables you write yourself: a users catalog
(`"role": "users"`), authorship (`trackAuthor`) and a membership catalog
(`membership`) instead of hand-written tables and set functions. Rights are
declarations too: `customActions`, `ownership`, `rightsContainer`,
`containerBinding` and `access` on objects; `accessDimensions`,
`membershipSources` and `assignmentSources` on the project; rights sets
(`rights-sets/`) and roles (`roles/`) are objects of their own. Every name in
them is a reference, so `rename` rewrites it and `delete` refuses while it is
used; the compiler checks them (rules `users.*`, `rights.*`) and `explain`
shows the derived rights contract, a role's contract and the rows of the
rights projection. Forms of each field, who reads what, and what carrier copies
forbid a `beforeWrite` handler: `references/people-and-rights.md` (also the
system rights catalogs and tenant creation: a scope root whose creator gets a
`rootCreator` role, with `creatorMember`; `references/people-and-rights.md` §
"Personal documents (`personalVariants`)").

Whether a screen offers an action — `useCan` and its answers (`allowed`, `denied`, `awaiting-snapshot`,
`server-decides`): `references/people-and-rights.md` § "Rights in the client: `useCan`".
Your own form instead of the standard card, with lines: `references/own-form.md`. The standard register screen edits the records of an independent information register; your own screen over `writeRecords`: `references/information-registers.md`. Totals of an accumulation register for a period (`Report`): `references/reports.md`.
Dependent values while a person edits (`<Name>.form.ts` beside the metadata file) and a field or column a person only sees (`"readOnly": true` in `presentation.form`; a view, not a protection): `references/form-code.md`. The warning `interface.not-shown-yet` names a declaration the compiler checks and no screen shows yet: remove it, or leave it until the issue it names is done.

```json simetra:add
{
  "target": { "kind": "Catalog", "name": "Currency" },
  "collection": "customActions",
  "element": { "name": "revalue", "requires": ["update"] }
}
```

A new scope kind comes with its root and membership catalog in one `add`
(`objects`): `references/people-and-rights.md`.

The PG schema `simetra` (identities, the current user, provisioning) belongs
to the platform and is reserved (`schema.reserved`); in SQL the current user is
`(select simetra.current_user_id())`. Both rules in full: the same reference.

## The SQL module: closed forms only

The `.sql` module of an object of a 1C kind accepts only:

- Functions in the closed shell, with `SET search_path = ''`, an explicit
  volatility and no overloads: a subscription handler in `plpgsql` that only
  checks, any other function a query function (`LANGUAGE sql`, one `SELECT`).
- Row rules: `ALTER TABLE <own table> ADD CONSTRAINT <name> CHECK (<rule>)`
  within a small grammar. The constraint needs a name and must target the
  object's own table or one of its own tabular-section tables.
- Movement query blocks in a document module.

A verbatim policy or trigger on a table of a kind, or SQL that writes one, is
an error, never debt (`sql.kind-table-verbatim`): use a right, an
`EventSubscription` or a command. Function bodies, session settings
(`sql.command-context-write`), code inside a command (`sql.head-not-allowed`),
domains, foreign keys, scope roots, extensions and promotion gates:
`references/sql-trust-boundary.md`.

Any other statement is rejected (`sql.statement-not-allowed`, `sql.closed-shell`,
`sql.row-rule-grammar`, …) with a hint that names the property that replaces it.
Follow the hint instead of rewording the statement. `CustomTable` and `PgEnum`
modules and the shared `metadata/sql/` folder are not closed: their content is
debt (below). Privileges on what the platform owns are generated
(`sql.generated-grant`).

A row rule shape:

```sql
ALTER TABLE <schema>.<own_table> ADD CONSTRAINT <rule_name> CHECK (<rule>);
```

## Function declarations: `declare-function` and `fix`

`declare-function` creates or replaces the record of one function in the
sibling `<name>.functions.json` (full replacement of `callers` and `check`, the
`id` is kept). It writes only when the folder gets no new repair-class error;
the one allowed change is the declared function's own error becoming
`sql.declaration-check-not-applied (firstStatement)`, which `fix` then repairs
by inserting the guard call as the first statement of the body. `fix` never
invents a right: the guard comes only from the declared `check`. In a folder
with repair-class errors `fix` writes when it removes at least one of them and
adds none (and the folder has no error outside the class). `declare-function`
also cuts the verbatim `GRANT EXECUTE` of the declared function: its ACL now
belongs to the platform. See `simetra-adoption` for the full chain.

## SQL debt

`metadata/sql-debt.json` lists the verbatim SQL units that the compiler still
tolerates. It only shrinks:

- Only `introspect` writes it, from the database. Never add an entry by hand.
- An entry that is no longer debt (its unit is gone or now has a closed form)
  fails `compile` with `sql.debt-stale`; `fix` removes exactly such entries
  and never adds one. A removed entry comes back only through `introspect`.
- A debt unit that is not in the list fails `compile` with `sql.debt-grows`.
  Express the statement as a property, an `EventSubscription` or a closed-shell
  function; moving it to another file does not make it acceptable.
- A project with an existing `sql/` folder and no list is seeded by running
  `introspect` again (see `simetra-adoption`).
- Debt SQL must not write `simetra.*`; its function bodies follow
  `sql.function-body-statement` (`references/sql-trust-boundary.md`); for
  `SECURITY DEFINER` and views see `references/people-and-rights.md`.

## The database: introspect and diff

`introspect` and `diff` read a live database and never write to it. The
connection comes only from the environment (`SIMETRA_DATABASE_URL`, or the
variable named with `--database-url-env`); never paste a connection string.
Scope, the shadow database, exit codes and how to judge a result are in the
`simetra-adoption` skill. `diff` output carries `applyState`: `absent` while
the database holds none of the platform's apply state, which the first `apply`
creates and `diff` does not count as a difference; `present` otherwise.

## The database: plan and apply

`plan` reads the database and writes `plans/<from>-<to>.plan.json`; show it to
the owner. `apply` applies exactly that file in one transaction, with the
reviewed `planHash`, confirmation and every `allow` item the plan names;
`rehearse` runs it and rolls back. Platform roles, re-validation, warnings,
refusals and recovery: `references/plan-and-apply.md`; platform roles —
`references/people-and-rights.md` ("Platform roles"); the row version epoch
after a restore — `references/row-version-epoch.md`. An MCP `apply` input:

```json simetra:apply
{
  "plan": "plans/initial-3f2a9c1b7d4e.plan.json",
  "planHash": "9b1d6e0c4f3a2b8d7e6f5a4c3b2a1908f7e6d5c4b3a29180f7e6d5c4b3a2918f",
  "allow": ["drift", "s2"],
  "confirm": true
}
```

## Signals: the Centrifugo config

Signals of committed commands reach clients through Centrifugo, which reads the
outbox table `simetra.signal_outbox`. Generate its config from the project
instead of writing it by hand:

```sh
pnpm exec simetra signals-config '{"origin":"https://app.example.com","issuer":"https://app.example.com","jwksUrl":"http://app:3000/simetra/signals/jwks"}' > centrifugo.json
```

- `origin` is the browser origin of the application, `issuer` the host origin
  that signs the tokens; the token audience is `centrifugo:<project name>`.
  `jwksUrl` is where the host serves its JWKS: `https:`, or `http:` only on a
  loopback address or an internal single-label service name. Anything else, or
  a hand-edited config that leaves the tool's whitelist, is refused.
- The config holds no secret. Give Centrifugo the DSN of the login role
  `simetra_signals` in its environment, in the two variables the tool names
  (`--format json` lists them): a direct connection, or a pooler in session
  mode only (the consumer needs `LISTEN`). Set the HTTP listener through the
  environment as well (`CENTRIFUGO_HTTP_SERVER_ADDRESS`,
  `CENTRIFUGO_HTTP_SERVER_PORT`).
- Run exactly one Centrifugo per application: history lives in its memory, so
  a second instance reading the same outbox would take signals its clients
  never see.
- While Centrifugo is down the outbox grows; it publishes the backlog when it
  is back. Trim old rows on your own schedule (`pg_cron` or an external cron)
  as the owner role: `SELECT simetra.signal_outbox_prune('1 hour');`.

## Agents over MCP

```sh
pnpm exec simetra mcp
pnpm exec simetra mcp --read-only
pnpm exec simetra mcp --database-url-env STAGING_DATABASE_URL
pnpm exec simetra mcp --allow-database-write
pnpm exec simetra mcp --data-url-env SIMETRA_DEV_DATA_URL --as <user-uuid>
```

`simetra mcp` serves the same tools as the CLI and reads the disk on every
call. Its launch flags are the owner's decision: a refused call names the flag
that would allow it; ask the owner, never change the server's args yourself.
What each flag allows, and the data tools over the development database:
`references/agents-over-mcp.md`.

## Pre-commit and CI

Check every metadata directory under the current directory with
`simetra compile --all`; add `--staged` to compile the Git **index** instead of
the working tree (what a pre-commit hook wants). Fields assigned once and reports are
compared with `HEAD`. In CI the directory equals `HEAD`, so add `--base origin/main`: the
common ancestor of that commit and `HEAD`.

```sh
pnpm exec simetra compile --all --staged
```

A rejected commit means the staged content does not compile: run
`simetra compile --all` for the working tree, fix, `git add`, commit again. Do
not bypass the hook with `--no-verify`. Setup and CI: `references/project-setup.md`.
