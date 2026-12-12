# External writer

A process outside the project (an importer, a reporting job, a sync worker)
that writes to the application database under its own login. The project
declares what that login may touch; the operator creates the login itself.

## Who creates what

| What                               | Who                                         | How                                      |
| ---------------------------------- | ------------------------------------------- | ---------------------------------------- |
| Platform roles and their logins    | `simetra roles`                             | run once, as a superuser                 |
| The writer login and its `CONNECT` | the operator, as a superuser                | one script, after `roles`                |
| Table grants on a `CustomTable`    | the project                                 | verbatim SQL in `metadata/sql/` (a declaration, not debt) |
| Sequence and function grants       | the project                                 | verbatim SQL in `metadata/sql/` (SQL debt today) |

The owner role `simetra_owner` has `NOCREATEROLE`: `plan` and `apply` never
create a role and never grant `CONNECT`. `roles` closes `CONNECT` to `PUBLIC`
on the application database, so a login without its own grant cannot enter.
What a cluster must offer is in `docs/cluster-requirements.md`.

There is no group role: the writer login holds its grants directly.

## Build order

1. `simetra roles` against the new cluster.
2. The operator script, as a superuser:

   ```sql
   CREATE ROLE app_writer LOGIN PASSWORD '…';
   GRANT CONNECT ON DATABASE app_db TO app_writer;
   ```

3. `plan`, then `apply`. The grants of the login are a declaration, for example
   `GRANT SELECT, INSERT ON TABLE public.external_feed TO app_writer;` in a
   `.sql` file under `metadata/sql/`. The table is a `CustomTable`; the grant
   is not listed in `sql-debt.json` (the closed form excludes a platform role,
   a provider API role, the provider owner role, a `pg_*` role, `WITH GRANT OPTION`, `PUBLIC` and a kind table).
4. Start the host. A second `plan` is empty.

The order matters: `plan` refuses a role named in the desired SQL that does not
exist yet, before it builds any shadow database.

## What the project owns

A grant on a table, sequence, function, schema and the other objects of the
application database is desired state: `plan` creates it, and it **revokes** a
grant on a managed object that the project does not declare. A grant made by
hand outside the project does not survive the next `plan`. Declare a table
grant on a `CustomTable` in `sql/` (qualify the table: `public.external_feed`,
not `external_feed`); a sequence or function grant is SQL debt today.

Known limitation: a table written by an external login needs an `identity` or
`uuid` key. A `serial` key needs a grant on its sequence, which is SQL debt
today.

`CONNECT` is not a declaration. The database, a login, a tablespace and the other
cluster-level objects belong to the operator.

## Diagnostics

| Code                             | Meaning                                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan.role-missing`              | A role that the desired SQL names does not exist on the target (or on the shadow base). Run `simetra roles` for a provider API role; the operator script creates any other login. |
| `sql.statement-not-allowed`      | `GRANT`/`REVOKE`/`COMMENT` on a database or another cluster-level object in a `.sql` file (detail `clusterObject`). Move `GRANT CONNECT` into the operator script. |
| `engine.shadow-load-failed`      | No longer expected for a missing role: `plan.role-missing` comes before the shadow.                                                                 |

## Another environment

A new environment is a new cluster, built in the same order: `roles`, the
operator script, `plan`. Do not copy the application database inside the same
cluster (`CREATE DATABASE … TEMPLATE`): Postgres does not copy database-level
grants, so the copy is open to `PUBLIC` (`CONNECT`, `TEMPORARY`). Simetra
refuses (`roles.shared-cluster`) only when `roles` or the `CONNECT` of its
logins touch the copy, and it does not notice an open copy by itself. Do not
create such a copy; drop one that exists.
