# SQL trust boundary

What application SQL may do around the tables of a kind, and how to fix each
refusal; the router is `SKILL.md`. Every diagnostic below carries a hint with
the exact allowlist: read it, do not reword the statement until it passes.

Contents:

- Policies and triggers on a table of a kind
- Writes to a table of a kind
- Function bodies
- Code that runs inside a command
- Reading `sql.head-not-allowed`
- Session settings
- Other paths into a command
- Before a promotion

## Policies and triggers on a table of a kind

Only the platform attaches policies and triggers to a table of a kind (and to
its tabular sections), in any `.sql` file, shared `sql/` folder included.
A verbatim `CREATE POLICY` or `CREATE TRIGGER` there is the error
`sql.kind-table-verbatim`, and the unit can never be listed in
`sql-debt.json`. A hand-written policy would open rows past the rights, a
hand-written trigger would act inside every command. Use what replaces them:

- a policy → a right: a role's `grant` (with an extent), `ownership`,
  `access` or `publicRead` on the object;
- a trigger → an `EventSubscription` with a handler that only checks (below).

The same statement on a `CustomTable` is ordinary SQL debt until the table is
promoted into a kind.

## Writes to a table of a kind

Only commands write a table of a kind: write a change of its rows as a
command of the object or its TypeScript hook. No application SQL, in any
file and in debt too, writes one: an `INSERT`, `UPDATE`, `DELETE` or `MERGE`
in a function or procedure body whose target is a table of a kind, a tabular
section, a view of the model over one, the identity provider's account table
(`better_auth.user`) or any relation of the platform schema `simetra` is
`sql.kind-table-verbatim` with the form `functionBody`, also
inside a literal `EXECUTE`, a `DO` block or a function the body creates.
Reading the table (`SELECT`, `FOR UPDATE`, `UPDATE … FROM`, `MERGE … USING`)
and `LOCK` are fine. An unqualified table name counts in every schema,
because the body may run with any `search_path`: qualify the names of your
own tables. Such a function is never debt.

## Function bodies

The body of any function or procedure, in any file and in debt too, runs only
the statements the hint of `sql.function-body-statement` lists; the field
`statement` names the one refused. A body never changes the schema: move DDL
into metadata or a migration.

- `nonLiteralExecute`, `dynamicText` (a call of a builtin that executes SQL
  text, such as `query_to_xml`, or of any function of a provider schema that
  is not on the reviewed list, such as `extensions.dblink_exec`;
  in a body without an empty `search_path`, also an unqualified call that is
  neither a builtin nor a function of the model) and
  `language` (a language other than `sql` and `plpgsql`) cannot be judged:
  rewrite the function with static SQL or remove it. Partition maintenance or
  statistics through `EXECUTE format(…)` is refused on adoption for the same
  reason.
- `unread`: the compiler could not read part of the body; simplify it.
- A temporary table of the body is `CREATE TEMP TABLE … ON COMMIT DROP`, and
  every later reference to it (`DROP`, DML, a read) is `pg_temp.<name>`: an
  unqualified name could hit a table of the same name in your schema.
- A body leaves no session state behind its transaction: a pooled connection
  serves the next command of another user. A setting is `SET LOCAL` or
  `set_config(…, true)` with the literal `true`; `SET` without `LOCAL`,
  `RESET` and any other `set_config` are `sql.function-body-session-setting`.
  A temporary table named after a type of `pg_catalog` (`name`, `uuid`,
  `text`…) is `sql.function-body-temp-type`: rename it. A session-level
  advisory lock, `setseed`, `currval` or `lastval` is
  `sql.function-body-session-builtin`: take `pg_advisory_xact_lock` instead of
  the lock, and read the generated value from `INSERT … RETURNING` instead of
  `currval` or `lastval`, which depend on the state of the session.

Application SQL anywhere (a body, a view, a policy, a domain `CHECK`, a
default) calls only the platform and generated functions that read, such as
`simetra.current_user_id()`; calling another one is
`sql.platform-function-call`. Run the write through a command instead.

Expressions — a view, the `USING` and `WITH CHECK` of a policy, and the
defaults, generated columns, checks and index expressions of an adopted
table — call only allowlisted builtins, functions of the model by
`schema.name` and the listed provider functions, in any file and in debt too
(`sql.expression-call-not-allowed`): `set_config` and functions that execute
SQL text are refused there. A column default may also call
`nextval('<schema>.<sequence>')` of a sequence declared in the model.

The platform puts these texts of an adopted table, and the `pgType` of a `Raw`
column, into DDL as they are, so each holds exactly one expression or one type
name (`customTable.sql-form`):

- An expression has no second element after a comma, no alias, no `FROM` or
  other clause and no semicolon; a `--` comment ends with a line break. Split
  the text into separate checks, index keys or columns.
- A column default is inserted without parentheses. Put an expression with
  `COLLATE`, `AT TIME ZONE`, `IS`, `IN`, `LIKE`, `BETWEEN`, `NOT`, `AND` or
  `OR` in parentheses: `(now() AT TIME ZONE 'utc')`.
- `pgType` is a type name with an optional modifier and array bounds:
  `numeric(12,2)`, `extensions.vector(3)`, `text[]`. `NOT NULL`, the default
  and the collation go to the fields `notNull`, `default` and `collation`.
  `serial` and its variants are not types: use an integer type and `nextval`
  of a declared sequence in `default`.

The shell of every judged function (volatility, `SECURITY`, `search_path`,
`SET` options) is read from its `CREATE FUNCTION`. A separate
`ALTER FUNCTION` that changes it is refused
(`sql.function-settings-shell`, `RESET ALL` included): move the option into
`CREATE FUNCTION` and remove the `ALTER FUNCTION` statement.

## Code that runs inside a command

Kind module functions, subscription handlers, scope set functions, access
dimension value functions and movement query blocks run in the middle of a
command or a policy. The compiler judges them, and every function of the
model they call, by an allowlist (`sql.head-not-allowed`):

- **A handler only checks.** It reads with `SELECT … INTO`, assigns fields of
  `NEW`, raises errors and returns `NEW` or `NULL`. It writes no table and runs
  no `EXECUTE`, `CALL`, `SET`, cursor or `ASSERT` (a session setting can
  switch `ASSERT` off: check with `IF … THEN RAISE`). A `beforeWrite` handler on a provider
  table (`better_auth.user`) does not assign `NEW` either. A write the handler did
  belongs to a command or a TypeScript hook.
- **A handler never names the scope.** A `beforeWrite` handler assigns neither the
  scope column nor the key of a scope root (`subscription.handler-assigns-scope`):
  whoever calls the command passes the scope in the values of `create`. A handler
  may compare it and `RAISE`.
- **A register with a recorder is no `beforeWrite` or `beforeDelete` source**
  (`subscription.source-movements`): only the movement query of the document
  (`-- @movements`) computes its movements. Put a rule several documents share
  into an SQL function their queries call; check a movement in an
  `onWrite` or `onDelete` subscription with `RAISE`.
- **Everything else is a query function.** `LANGUAGE sql`, a string body of
  exactly one `SELECT` (no `INTO`, no `FOR UPDATE`, no data-modifying `WITH`),
  `SET search_path = ''` and no other `SET` option except a literal value of a
  date, number or text format setting such as `TimeZone`. It reads only qualified
  tables of kinds, adopted tables and views of the model, and calls only query
  functions of the model, generated functions that read,
  `simetra.current_user_id()`, the listed provider functions and allowlisted
  builtins. A function of a kind module that is not of this form belongs in
  a shared `sql/` file, called by nothing inside a command.
- **A head that computes a day or a time sets its zone.** The platform sets UTC
  in its own transactions, but an external login sets its own zone. A scope set
  function, an access dimension values function or a policy function that
  computes a day or a time, itself or through a function
  it calls, gets the warning `sql.head-settings`: add `SET "TimeZone" = 'UTC'`
  (or the zone the day is counted in) to its `CREATE FUNCTION`.
  The warning knows a list of names (`current_date`, a cast to `date`,
  `date_trunc`, …), not every form.
- **A policy only judges the row.** Keep no action (a write, a message to
  another system) and no secret in a policy of a `CustomTable` or in a function
  it calls: Postgres may evaluate the expression for a session that gets no
  rows, and an error text can carry a value.
- **Where an external login reads, name the zone in the expression.** In a policy
  and in a rights function that an external login reads, count a day with
  `now() AT TIME ZONE '<zone>'`: the warning does not see `current_date` in a
  policy condition, nor a date compared with `now()`.
- **A cast to a `reg*` type** names an object by text; only a string literal
  cast to `regclass` (read as that relation) is allowed in a head.

## Reading `sql.head-not-allowed`

The diagnostic names the head, the chain from the head to the construct, and
`construct` (with `detail`: the statement kind, function or relation):

| `construct`                                    | Fix                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `call`                                         | Schema-qualify the call, or replace it with an allowlisted builtin, a query function or a reading function of the platform     |
| `unqualified`                                  | Qualify the name: `pg_catalog.<name>` for a builtin in a view or a policy, `<schema>.<name>` for your own relation or function |
| `relation`                                     | Read a table of a kind, an adopted table or a view of the model instead                                                        |
| `statement`                                    | Move the write, `EXECUTE`, `CALL` or `SET` into a command or a TypeScript hook                                                 |
| `query`                                        | Make the body one plain `SELECT`                                                                                               |
| `language`, `searchPath`, `setting`, `sqlBody` | Fix the shell: `LANGUAGE sql`, `SET search_path = ''`, no other `SET` option, an `AS $$ … $$` body                             |
| `operator`                                     | Use an operator of `pg_catalog`                                                                                                |
| `unread`                                       | Simplify the part the compiler could not read                                                                                  |

## Session settings

- Any application SQL unit (subscription handlers wherever they live,
  object-module functions, and every statement of shared `sql/` files:
  functions, `ALTER FUNCTION`, views, domains, aggregates, policies) must not
  change the platform's session settings — `simetra.*`, the request claims
  (`request.jwt.*`), `session_replication_role` and the role (`SET ROLE`,
  `SET SESSION AUTHORIZATION` and their `RESET`) — in any form (`set_config`
  however it is qualified, `SET`/`RESET`, a function option, a write to
  `pg_settings` or a view over it, a literal `EXECUTE`): compiler error
  `sql.command-context-write`. The command context, the user and the role
  belong to the platform.
- In a debt unit — a statement of the `.sql` file of a `CustomTable` or a
  `PgEnum`, or of a shared `sql/` file, that is listed in `sql-debt.json`
  (a function in the closed shell, a subscription handler and a scope set
  function are never debt) — the rule is split by setting. A write to
  `simetra.*` or `session_replication_role`, `RESET ALL`, a write to
  `pg_settings` and a `set_config` whose name is not a literal stay errors (`sql.command-context-write`, marked
  `unit: debt`). A write to the role or the request claims is a warning
  (`sql.debt-session-write`): it may stay while the unit is debt, because
  code inside a command calls only query functions, which have no such write.
  Converting the unit into a closed-shell function turns that warning into
  the error above, so remove the named statement when you convert the unit.
  Write every `set_config` name as a literal: a name built at run time can name
  `simetra.*`, so it is an error in debt too.

## Other paths into a command

Postgres also runs SQL implicitly in the middle of a command. Each such path
is closed by its own rule:

- **Domain `CHECK`** — follows the rules of a query function: allowlisted
  builtins as `pg_catalog.<name>`, query functions of the model
  (`sql.domain-check-not-allowed`).
- **Reference from a kind to a `CustomTable`** — a command checks it as the role
  `simetra_command`. The platform grants that role `SELECT` on the key itself, so
  write no grant for it. With row-level security on, name `simetra_command` in
  `TO` of the policy people read the table by; otherwise
  `customTable.reference-unreadable` warns, and every new reference is refused.
  If the condition reads another table, put that query into a policy function.
- **Foreign key from a `CustomTable` to a table of a kind** — `onDelete` and
  `onUpdate` are only `restrict` or `noAction`
  (`customTable.fk-action-on-kind-table`): a cascade would write the child
  table from inside a command. Clean up the child rows in a TypeScript hook of
  the command, or promote the child table. The target names the key, not
  columns: `references: { object, key: "ref" }` (one local column) or
  `key: "scopedRef"` — the in-tenant composite key (scope column, key) of a
  scoped object that is not the scope root (two local columns: scope, then
  key). `scopedRef` guarantees that the target lies in the tenant named by the
  local scope column; that this column is the row's own tenant is up to the
  write policy of the `CustomTable`. `columns` on a table of a kind, or `key` on a `CustomTable` target,
  is `customTable.fk-target-not-key`. A foreign key check bypasses row
  level security, so a key on a guessable value (a code, a number) would
  reveal whether a row exists in another tenant; and the command role updates
  unique attributes, while the key never changes.
- **Scope root** — `onRootDelete: "cascade"` only when the root is an object
  of a kind (`scope.root-cascade-not-kind`): a `CustomTable` root is deleted by
  your SQL, and its cascade would write tables of kinds. Promote the root, or
  delete tenants through a command.
- **Extensions** — `CREATE EXTENSION … SCHEMA extensions` (a schema of the
  provider); without `SCHEMA` or with another schema it is the error
  `sql.debt-extension-schema`. Fix it with `ALTER EXTENSION … SET SCHEMA
extensions` in the database and `SCHEMA extensions` in the statement:
  Postgres picks an overload by argument types, so a name match with a model
  function would not make a call safe.

## Before a promotion

- A debt unit that writes a table being promoted is refused before any change
  (`promote.debt-writes-table`, every unit listed): rewrite the unit without
  the write, or delete it, then promote.
- A closed-shell function of the adopted table moves to the kind's module
  only when it is a query function; the others move to
  `sql/<schema>/<function>.sql`.
- An incoming foreign key with `cascade`, `setNull` or `setDefault` from a
  table that stays a `CustomTable` is set to `restrict` by the promotion
  itself (warning `promote.cascade-to-restrict`, one per key and event). The
  plan needs the permission `delete:<schema>.<table>.<constraint>` for
  `ON DELETE` and `update:<schema>.<table>.<constraint>` for `ON UPDATE`: after it, deleting the
  promoted row with child rows, or changing its key, is refused.
