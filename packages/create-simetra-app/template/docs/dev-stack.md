# Development stack

One command each for the database stack and for the database setup:

```bash
pnpm db:dev up             # Postgres with plpgsql_check, development flag on postgres; writes .env.dev on the first run
pnpm db:setup              # roles, Better Auth migration, plan and apply
pnpm db:dev up --signals   # Centrifugo for signals, after db:setup (Linux: host network)
pnpm db:dev up --files     # Garage (S3) for files: writes SIMETRA_S3_* to .env.dev, creates the key and the bucket
pnpm db:dev down [--volumes]
```

`.env.dev` holds the development passwords, the four connection strings,
`BETTER_AUTH_SECRET`, `SIMETRA_APP_ORIGIN` and the signal settings
(`SIMETRA_SIGNALS_URL`, `SIMETRA_SIGNALS_KEYS`) and, after `up --files`, the five
`SIMETRA_S3_*` variables of file storage; it is git-ignored. `pnpm db:setup`
reads it by itself; load it for the server with `node --env-file=.env.dev`.

`pnpm db:setup` passes `--dev-passwords` to `simetra roles` when any of the four
`SIMETRA_*_DEV_PASSWORD` variables is set (a missing one is named by the
refusal). It refuses any database host that is not loopback. `pnpm db:dev up`
marks the maintenance database `postgres` as a development database, where the
test entry `@simetrajs/designer/testing` creates its run databases; the image
itself carries no flag. `dev-user` and `seed` check the database with
`simetra dev-check` and need the development flag of the application database;
set it once after `db:setup`:

```sql
ALTER DATABASE app SET simetra.environment = 'development';
```

Two applications on one machine need different ports: start the first run as
`SIMETRA_PG_PORT=54330 pnpm db:dev up`. The compose project (and its volume) is
named after the project in `metadata/project.meta.json`.

If `.env.dev` is lost while the volume stays, the new passwords do not match the
existing server and roles: run `pnpm db:dev down --volumes`, then `up` again.
`roles --dev-passwords` never changes the password of a role that already exists.

## Signals

Centrifugo reads the outbox as the login role `simetra_signals`, so it starts
only after `pnpm db:setup`. `pnpm db:dev up --signals` generates
`docker/centrifugo/config.json` with `simetra signals-config` (no secret in it)
and starts the `centrifugo` service of `docker/compose.yaml`. The service is a
working example: pin the image tag and digest you have tested, and run exactly
one Centrifugo per application.

`pnpm signals:keys` prints a new value for `SIMETRA_SIGNALS_KEYS` (an Ed25519
key pair with a `kid` and the time from which it signs). In production keep the
private key in the secret store of the host, never in git.

What the cluster must offer, and why: [cluster requirements](cluster-requirements.md).
