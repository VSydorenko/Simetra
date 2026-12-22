# Local stacks, DB runs and CI

**Load when** you start or stop a local stack, run DB tests, or need to know
what CI runs. The prohibitions live in `AGENTS.md` § "Commands and gates";
the design of the pool, the stack guard and the run tag — postgres-profile
spec `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §10 and
ADR-0124. This file holds the operating details.

- A local stack is started only through its `pnpm db:pg:*` commands (pinned
  images), never through a global `docker compose` without the project name.
- The DB stacks are a pool of local `postgres` stacks (`SIMETRA_STACK=N`, 1…9;
  without the variable — stack 1, today's names and ports). Every stack is
  shared by every session and agent on the machine. The `globalSetup` of each
  DB project (`stack-guard.postgres.ts` over the guard module
  `packages/simetra/test/db/stack-guard.ts`) runs one DB run at a time per
  stack: a run without `SIMETRA_STACK` takes the first free live stack of the
  pool (`SIMETRA_STACK_POOL` narrows it) and, when all are busy, waits for any
  of them; an explicit `SIMETRA_STACK` waits for that stack. It refuses to
  start on a nearly full disk and fails the run when the stack differs
  afterwards. Start an extra stack with `SIMETRA_STACK=N pnpm db:pg:start` and
  stop it with `SIMETRA_STACK=N pnpm db:pg:stop --volumes` when you no longer
  need it; never stop a stack you did not start. `db:pg:start` refuses a
  running stack built from other stack files: the label
  `simetra.stack-files-hash` covers `docker/postgres/**` (the Postgres image,
  stage `stack` on top of the published stage `profile`) and
  `docker/postgres-stack/**`, not the rest of `docker/`; the refusal names the
  rebuild command. A DB test leaves nothing behind, failure paths included.
  Never drop stack objects your run did not create; report an orphan instead.
  The guard is per stack: runs on different stacks do not wait for each other.
  One vitest process runs one DB project.
- Every object a DB test creates on the stack (database, role, engine shadow)
  carries the run tag: name it through the run-tag helpers in
  `packages/simetra/test/db/connection.ts`; designer DB tests get tagged
  shadows from their setup file. The guard passes the run tag to every
  connection as `application_name` (`PGAPPNAME`); before it releases the lock,
  at the end of a run and on SIGINT, SIGTERM or SIGHUP, it ends the Postgres
  backends of its own tag, so an interrupted heavy query does not load the
  stack for the next run. On those signals it also kills its workers and drops
  the objects of its own tag only; after a SIGKILL they stay, and the next run
  names them. pnpm does not forward a signal sent to its own pid: stop a DB run
  by signalling its process group (Ctrl-C, GNU `timeout` without
  `--foreground`) or the vitest pid. A container of a run carries the
  `simetra-run=<tag>` and `simetra-stack=<stack key>` labels (`postgres` for
  stack 1, `postgres-N` for stack N; `runContainerLabels` in
  `packages/simetra/test/db/external.ts`) and a Garage bucket of a run is named
  `run-<tag>`; the guard reports both, removes its own containers and its empty
  buckets, and reports a non-empty bucket instead of emptying it.
- DB tests of the app template run through the parent package:
  `run-tests db --package e2e --filter <file>` (project `db` in
  `packages/create-simetra-app/vitest.config.ts`); the package `template` has no
  `db` level. `--mutate` does not go with `--package`: mutate by hand (replace,
  run, put back).
- Check a changed template script live as well: a temporary project name in the
  template's `metadata/project.meta.json` (it names the compose project and its
  volume) and your own `SIMETRA_PG_PORT` and `SIMETRA_GARAGE_S3_PORT` (shared
  stack 1 holds the default Garage port, another application may hold the
  default Postgres port). Afterwards run `pnpm db:dev down --volumes`, put the
  name back and remove `.env.dev`, `plans/` and the built image. Before you
  call a behaviour a defect, look for it in
  `packages/create-simetra-app/template/docs/`.
- CI (`.github/workflows/ci.yml`) runs the same four gates plus
  `pnpm metadata:check`, a `db` matrix on the postgres stack (each shard starts
  its own stack: base-state pgTAP through the Vitest runner with `simetra`, then
  `@simetrajs/designer` split by `vitest --shard`), and a
  `packaging` job (`pnpm build:packages && pnpm test:packaging`; it needs a
  running postgres stack, which the job starts: the scenario of the designer
  testing entry and the `test:db` of the template copy (a copy of
  `packages/create-simetra-app/template/` installed from the tarballs, which
  also runs its `typecheck`, `lint` and `test`) write to the database, locally
  too; the packaging step of
  `.github/workflows/publish-packages.yml` starts it too, through the same
  shared action `.github/actions/postgres-stack`). Two more jobs:
  `host-template` (template DB tests, the content and tarball build, security
  e2e in Chromium) and `windows-init` (the designer `init` unit tests on
  Windows). A PR that
  changes only documentation (every file under `docs/` or a Markdown file
  outside `packages/`) runs only the `Checks` job, and in it only the format check
  and the tests that read `docs/` — those live in `*.docs.test.ts` files and run
  with `pnpm test:docs`; a docs-only push on top of a green full run of the
  same PR against the same base skips the heavy jobs too (the `Changes` job
  prints the reason); a push to `main` runs every job. It
  does not run the anchor check — run it yourself whenever you edit docs or skills,
  or rename or move a file. Releases and npm publishing —
  `docs/architecture/release.md`.

The demo database is removed with `pnpm demo:drop`. Versions live in
`.node-version`, `package.json` and the stack files
(`docker/*/compose.yaml`, `docker/postgres/Dockerfile`).
