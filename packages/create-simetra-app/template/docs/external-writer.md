# External writer

The application declares rights on its own objects; the platform derives rights
on the platform's objects.

An external writer is a process outside the project (an importer, a reporting
job, a sync worker) that uses the application database under its own login. The
project declares what that login may touch; the operator creates the login
itself.

## Trust level

An external login has the trust level of the runtime. It sets
`request.jwt.claims` itself, and the database does not verify them. **Whoever
holds the connection string of such a login can act as any user** in every
policy and every function that asks `simetra.current_user_id()`. Keep that
string as secret as the runtime's, and give the login only to a program you
trust. A login with `BYPASSRLS` follows the same rule; it also skips the
policies.

## Who creates what

| What                               | Who                                         | How                                      |
| ---------------------------------- | ------------------------------------------- | ---------------------------------------- |
| Platform roles and their logins    | `simetra roles`                             | run once, as a superuser                 |
| The writer login and its `CONNECT` | the operator, as a superuser                | one script, after `roles`                |
| Grants on application objects      | the project                                 | verbatim SQL in `metadata/sql/` (a declaration, not debt) |
| Grants on policy functions and `simetra.current_user_id()` | the platform        | derived from the policies that name the login in `TO` |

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
   `.sql` file under `metadata/sql/`. The grant is not listed in
   `sql-debt.json`. See "What the project declares".
4. Start the host. A second `plan` is empty.

The order matters: `plan` refuses a role named in the desired SQL that does not
exist yet, before it builds any shadow database.

## What the project owns

A grant on a table, sequence, function, schema and the other objects of the
application database is desired state: `plan` creates it, and it **revokes** a
grant on a managed object that the project does not declare. A grant made by
hand outside the project does not survive the next `plan`. One exception: when
the grantee holds the grant `WITH GRANT OPTION` and has granted it on, the
revoke fails and stops `apply` (`2BP01`). Until you run `REVOKE … CASCADE` by
hand, every role in that chain keeps the privilege.

### What the project declares

Name every object with its schema and every login by name:

| Object | Privileges |
| ------ | ---------- |
| `ON TABLE` a `CustomTable` (columns too) or a view of the application | any |
| `ON FUNCTION schema.name(argument types)` of the application | `EXECUTE` |
| `ON SEQUENCE` that the `DEFAULT` of a `CustomTable` column names in `nextval` | `USAGE`, `SELECT` |
| `ON SCHEMA` of the application, except the schema of a policy function | `USAGE` only |

Outside this form: `ALL … IN SCHEMA`, `WITH GRANT OPTION`, `GRANTED BY`,
`PUBLIC`, a platform role, a provider role, a `pg_*` role. The Supabase names
(`anon`, `authenticated`, `service_role`, …) are reserved too: an application that
moves from Supabase gives its login another name. An external login
neither reads nor writes a table of a kind directly: `SELECT` on it is neither
declared nor derived. After a table is promoted, the application reads it through
`runtime.read` or `readParts` and writes it through `run`. A grant on a
materialized view or a procedure is outside the form too and stays SQL debt: use
a view or a function instead.

A `SECURITY DEFINER` function runs as its owner, past row level security. You may
grant one to the login by name when nobody else can execute it: revoke `EXECUTE`
from `PUBLIC`, from each API role and from the command role. If the function reads a table under row
level security, `compile` warns with `sql.definer-reads-rls`. **Checking the
caller inside such a function is the responsibility of the application.** Where
the grants and policies of the login are enough, as in most reads, prefer
`SECURITY INVOKER`.

- If `PUBLIC`, an API role or the command role can execute it too, it is an
  error (`sql.definer-caller-unchecked`).
- A function declared in `<name>.functions.json` accepts the grant only with the
  caller `user` and a `check`; otherwise it is `sql.generated-grant`. A `check`
  names an object that has a rights contract, and a `CustomTable` has none. Do
  not name an unrelated object in `check`: it checks nothing.

### What the platform derives

Do not write these grants: name the login in `TO` of the policy, and the
platform generates them.

- `EXECUTE` on a policy function. The function lives in a closed schema, and no
  `USAGE` on that schema is derived: do not declare it, and declare no grant to
  the login on anything else in that schema. The policy still runs the function,
  and a direct call by the login fails with `42501`. The grants on the table
  itself, and `USAGE` on its schema, stay yours to declare.
- `USAGE` on the schema `simetra` and `EXECUTE` on `simetra.current_user_id()`,
  when a policy that names the login calls that function itself. Nothing else in
  that schema is open to the login.

`CONNECT` is not a declaration. The database, a login, a tablespace and the other
cluster-level objects belong to the operator.

## Diagnostics

| Code                             | Meaning                                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan.role-missing`              | A role that the desired SQL names does not exist on the target.  Run `simetra roles` for a provider API role; the operator script creates any other login. |
| `sql.debt-grows`                 | The grant is outside the declared form: name the object with its schema, one of the objects and privileges in "What the project declares".           |
| `sql.definer-caller-unchecked`   | `PUBLIC`, an API role or the command role can execute an undeclared `SECURITY DEFINER` function. Revoke `EXECUTE` from them, or declare the function.  |
| `sql.definer-reads-rls`          | A warning: the login reads a table under row level security as the owner of the function or view. Make sure that is what you want.                  |
| `sql.policy-helper-correlated`   | Reason `openSchema`: the schema of a policy function is open, for example by a `USAGE` or function grant to the login. Remove the grant, or move the object it names. |
| `plan.policy-function-reachable` | A role on the target reaches both `EXECUTE` on a policy function (this login, or a role it is a member of) and `pg_read_all_data` or `pg_write_all_data`, so it could call the function directly. Revoke the membership that the hint names, and declare `SELECT` on the tables the login needs instead. |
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
