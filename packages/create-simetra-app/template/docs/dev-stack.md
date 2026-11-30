# Development stack

One command each for the database stack and for the database setup:

```bash
pnpm db:dev up             # Postgres with plpgsql_check; writes .env.dev on the first run
pnpm db:setup              # roles, Better Auth migration, plan and apply
pnpm db:dev up --signals   # Centrifugo for signals, after db:setup (Linux: host network)
pnpm db:dev down [--volumes]
```

`.env.dev` holds the development passwords, the four connection strings,
`BETTER_AUTH_SECRET`, `SIMETRA_APP_ORIGIN` and the signal settings
(`SIMETRA_SIGNALS_URL`, `SIMETRA_SIGNALS_KEYS`); it is git-ignored. `pnpm db:setup`
reads it by itself; load it for the server with `node --env-file=.env.dev`.

`pnpm db:setup` passes `--dev-passwords` to `simetra roles` when the four
`SIMETRA_*_DEV_PASSWORD` variables are set, and marks the database as a
development database (`simetra.environment = 'development'`), which `dev-user`
and `seed` require. It refuses any database host that is not loopback.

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
