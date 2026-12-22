# Postgres cluster requirements

What a Postgres server must offer before `simetra roles`, `plan` and `apply`
work against it. The development stack in `docker/compose.yaml` meets all of
it; a production or staging cluster has to be checked against this list.

| Requirement                                                                                                       | Why                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres 17 or newer                                                                                              | The minimum version Simetra supports; older servers are refused before anything is written.                                                                                                                                                                                                 |
| The extension `plpgsql_check` is available (`SELECT 1 FROM pg_available_extensions WHERE name = 'plpgsql_check'`) | `roles` installs it into the schema `extensions`; `plan` and `apply` use it to check function bodies. Install the server package (for Debian images `postgresql-17-plpgsql-check`) and restart the server if its settings need it. A server without it is refused by name before any write. |
| `roles` runs as a superuser: the database URL you give it is a superuser URL of the application database          | It creates cluster roles, the application database, the schemas `extensions` and `better_auth`, the extension and a sealed template database for shadows. Managed services that withhold superuser cannot run it as is.                                                                     |
| The cluster may create a role with `BYPASSRLS` and `CREATEDB`                                                     | The owner role `simetra_owner` has both attributes: it applies the schema as the owner of the database, and the generated policies are enforced for every other role.                                                                                                                       |
| The server has an ICU collation of the sort language of the project (`SELECT 1 FROM pg_collation WHERE collprovider = 'i' AND colllocale = '<sortLanguage>'`) | `sortLanguage` in `project.meta.json` (`en-US` when absent) is the language by which the database and the client sort text. `roles` creates the database and the template with it; a database that exists with another collation is refused by `roles` and `plan`, because a collation cannot be changed in place. Choose the language before the first `roles`. |
| The application database is owned by `simetra_owner`                                                              | An existing database with another owner is refused.                                                                                                                                                                                                                                         |
| Simetra login roles connect to the application database only                                                      | A login role that may connect to another database of the cluster makes `roles` refuse (`roles.shared-cluster`): the cluster must not be shared with other applications under these roles.                                                                                                   |
| Direct (or session-mode pooled) connections for `plan`, `apply` and the signals consumer                          | They use session state and advisory locks.                                                                                                                                                                                                                                                  |

## Passwords of the login roles

`roles` creates the login roles `simetra_owner`, the Better Auth role, the
runtime role and the signals role without a password. In a production cluster
set them yourself (`ALTER ROLE … PASSWORD …`) and put the connection strings in
the environment of the application. For a development database
`simetra roles --dev-passwords` sets the passwords from
`SIMETRA_OWNER_DEV_PASSWORD`, `SIMETRA_AUTH_DEV_PASSWORD`,
`SIMETRA_RUNTIME_DEV_PASSWORD` and `SIMETRA_SIGNALS_DEV_PASSWORD`, only for roles
it creates in that call, and only for a database on this machine (a loopback
address or a Unix socket). The password travels in an `ALTER ROLE` statement, so
a server with `log_statement` set to `ddl` or `all` writes it to its log, a failed
statement is logged with its text under the default `log_min_error_statement`, and
the text is visible in `pg_stat_activity`: use the
option for throwaway development databases only.
`pnpm db:dev up` writes these variables to `.env.dev` and `pnpm db:setup` passes
the option.
