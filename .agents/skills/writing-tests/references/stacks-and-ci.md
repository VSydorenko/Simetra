# Local stacks, DB runs and CI

**Load when** you start or stop a local stack, run DB tests, or need to know
what CI runs. The prohibitions live in `AGENTS.md` § "Commands and gates";
the design of the pool, the stack guard and the run tag — postgres-profile
spec `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §10 and
ADR-0124. This file holds the operating details.

## Contents

- [Stacks and DB runs](#stacks-and-db-runs)
- [Property tests: pinned seeds and the search](#property-tests-pinned-seeds-and-the-search)

## Stacks and DB runs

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
- A full CI run happens once per task. A draft PR gets the short set: the jobs
  outside `ci.fullJobs` of `.agents/kit.profile.json`. `pr-gate land` marks the
  accepted PR ready, and that starts the full run. A push to `main` repeats it
  only when its tree differs from the tree the PR run proved. A block that
  changes SQL, rights or the schema engine therefore runs its narrow DB tests
  locally before hand-off.
- CI (`.github/workflows/ci.yml`) runs the same four gates (the unit
  tests as a `test` matrix: `simetra` split by `vitest --shard`, every other
  package in one part through `--filter='!simetra'`, so a new package joins by
  itself) plus `pnpm metadata:check`, a `db` matrix on the postgres stack (each shard starts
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
  prints the reason). It
  does not run the anchor check — run it yourself whenever you edit docs or skills,
  or rename or move a file. Releases and npm publishing —
  `docs/architecture/release.md`.

The demo database is removed with `pnpm demo:drop`. Versions live in
`.node-version`, `package.json` and the stack files
(`docker/*/compose.yaml`, `docker/postgres/Dockerfile`).

## Property tests: pinned seeds and the search

- Every `fc.assert` and `fc.check` takes its seed and number of runs from
  `packages/simetra/test/property-run.ts` (held by
  `property-run-guard.test.ts`): `propertyRun(name, { seed, runs })` for a
  property the search moves, `fixedRun(seed, runs)` for an expectation that
  belongs to one seed (a self-check that must find its defect). Randomness
  inside a run (`Math.random`, generated ids) is seeded too, with
  `innerSeed(run, pinned)`. A replay keeps its own `seed` and `path`.
- Without variables every property runs on its pinned seed, so CI gives one
  answer for one commit; the log names each seed
  (`property <name>: seed <n>, runs <n>`). Coverage counters are judged only
  there: put them behind `if (searching) return`.
- `CORE_MODEL_SEED=random` draws new seeds, `CORE_MODEL_SEED=<n>` replays the
  seed of an issue, `CORE_MODEL_RUNS=<n>` sets the runs of every property in
  any mode; time budgets grow with the runs (`budgetFor`).
- The search runs in `.github/workflows/model-search.yml`: daily on `main` and
  by hand on a branch. It blocks nothing, and no PR needs it before hand-off.
  A counterexample on `main` makes an issue with the seed, the path and the steps
  (`scripts/model-search/report.mts`); the same message of the same property in
  an open issue, or in one closed as not planned, is a known finding: only a log line with the number of that
  issue, no comment; its new seed is in `Summary` and the artifact. On a branch, and for a red run without
  a counterexample, only the run is red; its `Summary` job tells a finding from
  a search the time limit cut and from another failure. A new
  file with a property is added to the matrix of the workflow.
- **Pin a finding by its steps**, as a case of `model-regressions.test.ts` (or
  of the model's own file) with a literal list of steps, not only by its seed:
  the next change of a generator gives the same seed another sequence. The
  jitter and the ids of a search run come from the seed of the finding, so a
  case of the core model sets `runState.pinnedRandom` to that seed; without it
  the steps may pass by the defect. The
  case must be red on the code before the fix; a replay that stays green under
  the mutation of its rule is removed, because it only looks like protection.
