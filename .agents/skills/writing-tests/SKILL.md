---
name: writing-tests
description: "Use when you add or change tests in this repo (Vitest unit, DB `*.db.test.ts`, pgTAP), write the test steps of a plan, or review test form."
---

# Writing tests — Simetra

Sets the level to test at (unit before DB), how to build fixtures (shared
builders, not inline metadata JSON), when to table-drive, what to assert
(diagnostic codes, not message text), the DB-time budget and the boy-scout
rule for existing test files. Complements the `vitest` skill (library API) and
the `test-honesty` lens of `landed-review` (does the test prove anything).

A test earns its place by **proving a behaviour that could break**: it fails
when the behaviour breaks and passes otherwise. Its cost is not the lines but
the run time, the setup a reader must parse, and the edits it forces when the
behaviour has not changed. Keep the proof, cut the cost.

Most test bloat here is setup, not checks: metadata spelled inline, the same
fixture copied between files, near-identical cases written by hand. The rules
below stop it from growing; an existing file is brought in line only where you
touch it (§ 6).

## 1. Prove behaviour, red first

- Write the test before the change and see it fail for the reason you expect.
  The evidence is `run-tests <level> --filter <file> --at <commit before the
  fix>`; what each role proves, where a mutation runs and the words of a
  verdict live in the agent-kit canonical text
  "Test evidence" of the `landed-review` skill (kit ADR-0029).
- A guard against data loss or a security hole (rights, promotion, apply,
  generated SQL) gets a test that a **mutation of the guard** turns red — one
  per guard, not one per syntactic variant of the same input.
- Rigor follows risk (`AGENTS.md`, principle 8; ADR-0153): a rare edge case
  whose only effect is a briefly stale screen or a redundant background
  request, healed by the next read, interval or user action, gets one
  known-limitation line in its spec, not a test. The oracle is the spec,
  never "what `main` does now": a refactor proves itself with the existing
  behaviour tests, without a characterization copy of the old behaviour.
- **A plan lists its checks before code**, one row each: rule — harm when it
  breaks — the one cheapest level that sees it. A test outside the list needs a
  reason, also when a reviewer asks for it. Rights, the database and data loss
  get full rigor; a screen gets one browser pass and a few tests per unit.
  Existing tests are cut only in files the task touches.
- Run a mutation with `run-tests <level> --mutate … --filter …` (or
  `--mutations <file.json>`): it mutates, runs and puts the file back, and its
  `next:` line is the PR-table row. The implementer mutates in its task
  worktree; a reviewer only in a `pr-gate scratch add` copy, never in a shared
  tree. Never `git stash` (the stash is shared by every worktree).
- The oracle is a literal, not the constant the mutation changes. A mutation
  that stays green may be equivalent: first check whether the form can tell
  the behaviours apart.
- A mutation list for a block names every invariant of the plan, and each
  mutation's `--filter` is the test file that must kill it: a mutation pinned
  to another file "survives" falsely.
- Each gate of a fact gets its own narrow test: an exhaustive oracle that a
  second gate also satisfies leaves a mutation of the first gate green.
- A `vi.fn` spy that returns a promise handles that promise itself, so a test
  of "an asynchronous rejection is ignored" can be green before the fix; the
  red run at the base commit is what catches it.
- The oracle must be able to see the defect and must not share code with the
  side under test: a verify built on the same SQL as the rebuild is a
  tautology; a leak check reads the raw Postgres error, because the command
  mapping drops `DETAIL`; a race guard asserts the outcome (the counter, the
  rows), not that a call waited; a shadow-path test first proves the shadow
  answers differently; a row read after `commandAs` sees the state before the
  call, because the helper rolls back to its savepoint — assert the refusal,
  or read before the rollback.
- A case or a probe about a state first asserts that the state was reached;
  without that a green run, or a refuted finding, proves nothing. An
  intermittent failure is first reproduced (the Vitest `repeats` option under
  load, with the order of events recorded), then explained.
- A path of several steps (metadata file → plan → SQL) has one case through its
  entry point (the tool's `run`): a test that hands a value from one function to
  the next hides a gap between them.
- Model tests (property-based, e.g. the T4 core model): each self-check
  mutation runs on a pinned seed (`SELF_CHECK_SEEDS`, `SELF_CHECK_EXAMPLES`)
  found once by a search, not on random runs; its `CAUGHT_BY` names only the
  failure of its own oracle, never a broader message another check also
  produces. The model grows with its mechanism: a block that adds a mechanism
  to the core adds its steps and invariants to the model in the same block.
- A property takes its seed and number of runs from `propertyRun`; how the
  pinned seeds, the search and the pinning of a finding work —
  `references/stacks-and-ci.md`.
- A code defect the model finds is never answered by weakening the oracle.
  Keep a minimal explicit replay of the failing steps (`it.fails` or a skipped
  seed that links the issue) and report the fork to the architect.
- A test of a lint rule on a virtual fixture outside `allowDefaultProject`
  gets a `Parsing error` with `ruleId: null`, so both the "refused" and the
  "allowed" (`toEqual([])`) cases pass falsely. The helper fails on `fatal`
  or `ruleId === null`.
- Time-dependent code is tested with fake `performance` / `setTimeout`; real
  timers flake under load.
- Do not test a temporary state of the process ("rejects a field until it has
  a consumer"): when the state ends the test is deleted, and until then it
  proves nothing about the product.
- Do not restate a Zod schema case by case. One table-driven test per schema
  covers its accept and reject forms (§ 3); behaviour that the schema enables
  is tested where it is consumed.

## 2. Pick the cheapest level that proves it

**A shape rule before a test.** A defect class that comes back a second time
and shows in the form of code is closed by a shape rule, not one more test per
case (`AGENTS.md`, principle 8; the rule and its trigger: agent-kit
`mechanism-review` skill, verdict reference, "Tools that close the class"). In Simetra the shape rule is an ESLint zone
(`packages/simetra/eslint.*.js`) for TypeScript or a compiler diagnostic
(`sql.*`, `plan.*`) for generated SQL; it gets one fixture catalog and a
mutation (remove the rule → red). A test that scans source is the fallback
only where neither can state the rule.

**A guard test** (a test that scans source) follows one contract:

- it finds its target by symbol through the type checker (aliases, re-exports,
  wrappers), never by name or text;
- it judges against a list of what is allowed, not a list of what is banned;
- it has a positive control: files scanned > 0 and targets found > 0;
- it derives its inventory (entries, anchors, helpers) from the code; a
  hand-written list holds only exceptions, each with its reason;
- a table that repeats a fact of another owner is built from that owner's
  output, and its oracle reads an independent source (the compiled model), with
  positive and negative cases; exceptions are checked for equality with the
  full set, or come from a registry fact;
- a header comment states its guarantee boundary and threat model: it catches
  an accidental regression, not a deliberate bypass written in this repo, so a
  bypass built on purpose in a scratch file is not a major finding;
- the third bypass of the same class ends the rounds: write the boundary down
  and open an issue for the mechanism.

A rule that several blocks of a lint config set over the same files has a test
of the effective config (`calculateConfigForFile`) on a sample file of each
zone.

| Behaviour | Level |
| --- | --- |
| metamodel, compiler stages, contracts, diagnostics, rendered SQL text | unit (`*.test.ts`) |
| that Postgres accepts, executes or plans the SQL (RLS outcome, DDL apply, engine plans, EXPLAIN shape, locks) | DB (`*.db.test.ts`) |
| provider base state | pgTAP |

A React test (`ui`, `shell`, `data/react`) runs in jsdom per file: it opens
with `// @vitest-environment jsdom` and stays a `.test.ts` that builds
elements with `createElement`, without JSX.

**A DB test needs a reason the unit level cannot give** — state it in the test
name or a one-line comment. A full DB run is a shared, serialized
resource (one run at a time per stack); every DB case is paid by every
later run of every session. Prefer one DB case that walks a scenario over
several that each rebuild the same database. A lock-order claim (sorted
keys, a fixed order of tables) gets one DB case where connections take the
same keys in swapped order and no `40P01` follows. Removing a sort is often
invisible to it (the planner sorts for grouping anyway, and two sessions with
the same order never conflict): pin the order with a unit oracle on the
generator (one order expression at every write site), and make the DB case
three sessions — C holds one key, A and B take the others in opposite orders
— waiting through `waitForLock`, not a timer. A lock case never runs in
`withRollback`: the deploy in the same transaction already holds table locks,
so commit the model (`taggedModelDatabase`); the waiting session must contend
on the row the claim is about. A probe that a row is locked uses
`FOR NO KEY UPDATE NOWAIT`: a `FOR KEY SHARE NOWAIT` probe does not conflict
with an `UPDATE` of non-key columns and can still wait on the version chain.
A held `FOR KEY SHARE` shows only to `FOR UPDATE NOWAIT`. Name stack objects
only through
the run-tag helpers (`AGENTS.md` § "Commands and gates"; stacks, the guard
and CI — [references/stacks-and-ci.md](references/stacks-and-ci.md)).
DB files (spec `docs/superpowers/specs/2026-11-08-postgres-profile-design.md`
§10.5): a case bound to the postgres stack itself goes to
`*.postgres.db.test.ts`, any other to `*.db.test.ts`; project `db` runs both.
Take the request role and the identity table from the profile helpers instead
of spelling them.
Connection model (same spec, §10.3): tests connect through the stack
superuser with the session role set to the owner. Leave the owner role only
through the helpers (`restoreOwnerRole`, `asSessionLogin`, `asStackSuperuser`
in `packages/simetra/test/db/connection.ts`), and use the superuser only as an
observer or for setup the owner cannot do (`CREATE ROLE`, `CREATE EXTENSION`);
name each such use in the report. Never `GRANT … TO CURRENT_USER`. A test role
granted to the owner needs `WITH INHERIT TRUE`, because `simetra_owner` is
`NOINHERIT`.
A test never changes a role the stack already has: no password, membership or
setting on a platform role (`simetra_signals`, `simetra_signal_consumer`, …),
not even with a reset in `afterAll`. Another session sees the change while the
run lasts and after a SIGKILL; a tagged member of a platform group also makes
the role gate refuse every `plan` on the stack. Create a run-tagged copy of
the same shape instead, derive its shape from the T0 role data
(`LOGIN_ROLE_PARENTS`, `LOGIN_ROLE_SETTINGS`), and pin that shape with one case
that compares the copy with T0.
Seed users only through provisioning or `signUp` (`packages/simetra/test/db/auth.ts`):
a bare row in the users catalog has no identity, so `current_user_id()` returns
`NULL` and every command fails with a misleading `no-right`.

A warm-session case orders the calls inside one session's life: session A
calls, session B alters and commits, A calls again; an `ALTER` committed
before the first call proves nothing. A deploy-level case puts the warm call
between planning and apply: planning itself drops the cached plans.

An `EXPLAIN` of a parametrised function with bound values shows a custom
plan; a generic-plan claim needs `PREPARE`, `plan_cache_mode =
force_generic_plan` and `EXPLAIN EXECUTE` (a `$n` in `Index Cond` marks it).
Assert per node (index name and `Index Cond`), not only the absence of `Seq
Scan`. Probe an expression index with every typmod form (`varchar(n)`,
`numeric(p,s)`, arrays): inlining adds a `RelabelType` a uuid or text probe
never shows.

Designer DB files run one after another (`fileParallelism: false` in
`packages/designer/vitest.config.ts`: roles are cluster-wide and the catalog
extract sees them). Inside a file, tests run concurrently only after the file
passes an isolation audit; then it opts into `describe.concurrent`, capped by
`maxConcurrency`. The audit checklist:

- every test works in its own shadows or copies;
- no mutable file-level state, and no shared `vi.spyOn` / `vi.mock` whose call
  counts a test reads;
- cluster state (roles, role grants, `alter system`) changes only in
  `beforeAll`;
- no `toMatchSnapshot`, `expect.assertions` or `expect.hasAssertions` through
  the global `expect` — a concurrent test takes that `expect` from its context;
- tests sensitive to timing or to other sessions (lock holders,
  `pg_stat_activity`) sit in a separate sequential `describe`;
- a file that is unstable in three runs in a row stays sequential.

## 3. Fixtures: builders, not inline metadata

- Build metadata through the shared fixture modules next to the tests
  (`packages/simetra/src/compiler/__tests__/fixtures/`, `helpers.ts`;
  designer DB support in `packages/designer/src/__tests__/support/`). Start
  from the minimal stable default of a fixture and override only what the case
  is about — the reader should see the one property under test, not forty
  lines of a project.
- When the same setup appears in a second test file, move it into a builder
  in the fixtures module instead of copying it.
- Shared fixtures keep stable defaults; a later task never changes what an
  earlier assertion relies on — it adds an override in its own test.
- A DB fixture object whose numbering is not under test declares
  `numbering: { autonumber: false }`: an autonumbered object queues parallel
  runs on its counter row; so does an object whose rows a test moves between
  scopes (the number stays and collides) and a seed of many rows (one counter
  upsert per row).
- Build and compile a model once per file: every call of a fixture builder draws
  fresh ids, so two fixtures of the same shape differ in every id that generated
  SQL carries. A test that a field changes the model hash therefore derives both
  sides from one fixture; with two separate fixtures it is always green. A
  variant fixture that a mutation needs (a second resource, a second recorder
  type) lives in the test's own support file, not in the shared default.
- A catalog of cases (diagnostics of one rule, accepted forms of one schema,
  kinds × facts) is one `it.each` / `describe.each` table, not N hand-written
  `it` blocks.

## 4. Assert the contract, not the wording

- Assert diagnostic **codes**, pointers and parameters. Message text is
  asserted only by the tests that own the message catalog
  (`packages/simetra/src/compiler/__tests__/messages.test.ts`) or where the text
  itself is the contract (a CLI output format).
- Assert outcomes (the plan, the compiled contract, the rows the role sees), not
  the internal calls that produce them.
- Compare structures with structural equality, not the shape of a projection:
  a shape check stays green under mutations.
- For generated SQL, compare parsed trees or whole statements;
  `toContain` on a fragment proves presence, not the statement.

## 5. Size signals that trigger a rethink

- one test longer than the code it checks;
- the same metadata literal in more than one file;
- more than a handful of near-identical `it` blocks (→ table);
- a new DB test whose assertions read only compiler output (→ unit).
- a test that pins old behaviour, or scans source for a form an ESLint zone
  or a compiler diagnostic could refuse (§ 2).

None of these is forbidden; each needs a reason you could say in review.

## 6. Existing tests: the boy-scout rule

Feature work does not rewrite tests it does not touch. In a file you touch,
the tests you add or change follow this skill, and setup you would otherwise
copy goes into a builder. Wholesale cleanup of old files is a separate task,
not a side effect of a feature.

## 7. In plans and reviews

- A plan's test steps name the level (unit or DB) and, for DB, the reason;
  they reuse or add builders instead of spelling metadata inline.
- The `test-honesty` lens of `landed-review` checks both questions: does the
  test prove the behaviour (mutation), and does its form follow § 2–§ 4.
- Reviewers check mutations by the role table of the kit canonical text
  ("Test evidence"): the task-reviewer re-runs 2–3 from the report at the
  task's final HEAD, the block reviewer mutates new invariants and paths
  another layer masks; a claim without a `run-tests --mutate` row is not
  evidence. A green mutation of one of two gates over one fact means "no
  isolating case", never "dead". A guard that lives in a trigger condition or
  a security boundary needs a DB case; a review by reading misses an inverted
  condition.
- A red `run-tests` run: it re-runs each failing file alone
  and prints the class; read the class, do not re-run by hand. A hash or snapshot
  mismatch is a real red. Pinned hashes and budgets (the model hash in
  `runtime-catalog.test.ts`, the digest in `custom-table-physics.test.ts`, the
  tool-list budgets) change in the same commit as the generated SQL that moves
  them; check them at the task base with
  `run-tests unit --filter <file> --at <base>`.
- Locally run only `--filter <file>` for the files you change; the full levels
  and `--changed` run in GitHub CI on a draft PR. Before a push, also run these
  guards, which otherwise fail only in CI:
  - a guard that reads sources as files is outside the import graph:
    `run-tests unit --package simetra --filter guard`, and
    `run-tests unit --filter core-error-source` for a new code or refusal
    reason in the compiler, and `run-tests unit --filter role-switch` for a new
    or changed DB test (`git grep -lE 'readdirSync|createProgram' -- '*.test.ts'`
    helps to find the others);
  - a change of generated SQL or of the template metadata: `pnpm generate` in
    `packages/create-simetra-app/template`, in the same commit
    (`pnpm metadata:check` does not refresh these catalogs;
    `generated-fresh.test.ts` compares them);
  - a change of public types of `simetra`: typecheck of `@simetrajs/designer`; a
    changed package entry or export also needs
    `pnpm build:packages && pnpm test:packaging`;
  - a T0 wire field that becomes required: `git grep` the exact expectations in
    the designer `*.db.test.ts` files; a module that moves between entries: the
    `CHUNKS` list in `published-packages.pack.test.ts`.
