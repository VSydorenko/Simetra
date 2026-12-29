# Simetra

Simetra is an open-source (Apache-2.0) platform for business applications
described by metadata, in the spirit of 1C:Enterprise: an application declares
its objects (catalogs, documents, registers, …) and the platform derives the
mechanical rest — schema, permissions, server commands, data runtime, standard
screens, shell and tooling. It is meant for **any** business application; a
first consumer extends the concept but never narrows it.

This file holds only the stable rules every agent harness needs: boundaries,
invariants, discipline. Current state comes from the code; decisions from
ADRs; the state of a mechanism from `docs/architecture/`; a change in progress
from its spec; how-to from skills. Claude Code specifics live in `CLAUDE.md`.

## Language policy

- **Talk to the owner in Ukrainian**, even when the request is in English.
- **Code comments — Ukrainian**, and they explain **why**, not what.
- **Internal docs — Ukrainian:** specs, plans, BRD, ROADMAP.
- **Everything a consumer or contributor reads — English:** README, public API
  names, JSDoc on exported API, CLI and validation messages, skills, and this
  harness (`AGENTS.md`, `CLAUDE.md`).
- **Commits:** Conventional Commits prefix, description in Ukrainian.

## Messages for agents

The platform's consumers are mostly agents; people read the documentation.
Every message a consumer sees — a thrown error, a refusal reason, a compiler
diagnostic, a lint message, CLI output — states four things: what is wrong,
the rule in one line, the exact fix (which API or field to use instead), and a
stable code to search for. A new message follows this form; an existing one is
brought to it when a change touches it.

Diagnostics go to the technical journal, never to `console.*` or a raw log
callback: typed T0 events without values, delivered to the host only after
the call ends, never from inside a transaction; every consumer response
carries `requestId`. How: skill `tech-journal`.

## Sources of truth

1. **Long-lived docs** — decisions and their reasons in ADRs (`docs/adr/`),
   the state of a whole mechanism that outlived its block in
   `docs/architecture/` (one document per mechanism, not per tier or area),
   terms in `docs/GLOSSARY.md`. A closed block moves a rule that lives only in
   its plan or spec here (skill `agent-kit:close-block`).
2. **Specs** — `docs/superpowers/specs/`: the platform spec
   `2026-09-24-simetra-platform-design.md` and its sub-specs, the **what** of a
   change as state while it is built. A sub-spec refines the platform spec,
   never contradicts it silently. Until a mechanism has its mechanism document,
   its spec also holds the mechanism's state. New specs follow the agent-kit `spec`
   skill.
3. **Code** — the real state. Code and a doc disagree → a defect: fix the code
   or amend the doc. Silent drift is not acceptable.
4. **BRD** (`docs/BRD.md`) — what and for whom, no mechanisms; **ROADMAP** (`docs/ROADMAP.md`)
   — milestones. Status lives only in GitHub (skill `agent-kit:track`).
5. `docs/research/` — background for past decisions, not rules.

A deviation from a spec is reported, never decided silently. A deviation
approved mid-plan lands with its spec amendment in the same block; record the
spec impact ("none" or the § to amend) next to the decision.

**Task architect.** The owner may name a session the architect of a block. With
two architect levels this is the chief architect. It stands in for the owner on
technical decisions (plan forks, deviations, spec amendments the block needs),
researches before deciding, and reports to the owner afterwards. Executors send
forks to the architect and never approve their own deviations. Always the
owner's: commits and pushes outside the process, external actions (anything
published), dropping stack objects other sessions created (except a test-run
orphan, § "Commands and gates"), edits to `AGENTS.md` and `CLAUDE.md`, milestone
boundaries, the tier table, and product choices.

## Platform / consumer boundary

- **The platform gives a mechanism; the application decides.** The application's
  developer owns its objects, fields, rules and screens, its releases and
  deployments, and the moment it drops old structures. The platform never sets
  that policy, neither by its own release pace nor by the state of one consumer.
  Before a question to the owner, a goal, a spec or a task, name who acts. An
  application's developer acts → the result is a tool for every application, and
  the text must hold with the consumer's name removed. A consumer's case proves
  that a mechanism is missing; it is not the requirement.
- The platform knows no consumer vocabulary. Tenant scope is optional and
  generic: the application defines its scope kinds.
- Consumer-specific behaviour lives in the consumer's repo, behind platform
  extension points — never as a special case inside the platform.
- **This repo is public.** Never commit a consumer's private material: schema
  dumps, generated types of a real database, project refs, tenant or customer
  names, secrets. Spikes against real consumer data keep their results out of
  git.

## Target architecture

The tier, framework and engine-adapter boundaries are held by lint zones with
negative tests; changing the tier table is an owner decision.

- **Tiers** (platform spec §3): one package `simetra` with tier folders — T0
  `model`, T1 `compiler`, T2 `schema`, T3 `server`, T4 `data`, T5 `ui`, T6
  `shell`. **Imports go only downward.** A separate package exists only for a
  unit with its own life cycle (`@simetrajs/designer`, the app template);
  versions are lockstep. Held by `packages/simetra/eslint.tier-zones.js`,
  test `packages/simetra/test/tier-boundary.test.ts`.
- **Framework boundary:** T5 imports only React, T4 contracts, the navigation
  adapter interface and the headless UI libraries platform spec §9 names — a
  library joins T5 only after that spec names it — never routing, data
  fetching or the host framework. Framework adapters live
  in T6; only the host template and the studio (`src/studio` of `@simetrajs/designer`)
  import TanStack Start. Same lint zones, plus
  `packages/designer/eslint.zones.js`.
- **Engine adapter:** production sources of `simetra` import neither `pg` nor
  the pg-delta engine; the schema-engine adapter lives in `@simetrajs/designer`.
- **Consumer skills** ship inside their package, never in `.agents/skills`;
  platform agents never load a consumer skill.
- **`legacy/`** is a frozen prototype (the live tools are `@simetrajs/designer`):
  read it as a reference for new code, never build, test, import or extend it.
  Do not extend a package slated for deletion. A package whose fate platform spec §14 does not
  name — ask the owner before investing in it or removing it.

## Metamodel rules (T0 `packages/simetra/src/model`)

For T0 and every tier that reads metadata:

- **Zod schemas in T0 are the single source of truth** for metadata types;
  types are `z.infer`, never re-declared elsewhere. T0 has no runtime
  dependency except `zod`: no React, no UI, no Node APIs in library source
  (tests may use Node).
- Every kind schema carries a `kind` literal; no `z.any()`.
- **Standard attributes are derived from the kind**; the kind registry
  (`packages/simetra/src/model/kinds/`) is their source. They are never
  stored as custom attributes in metadata files; derivation rules change only
  with the spec. **Every branch on the
  kind reads the registry**, never the kind name.
- **One reference type, `Ref`** (`ref` or `allowedTypes`, mutually exclusive;
  one `MetadataRef` shape).
- Register fields: dimensions, resources, attributes; accumulation resources
  are `Integer` or `Numeric` only.
- Metadata files are diff-friendly JSON with no volatile data. New or changed
  schemas come with tests.
- **Identity is a UUID, not a name.** Every named element has a never-reused
  `id`; files reference by logical name, the compiler resolves to ids.
  `physicalName` is assigned once (a rename emits no DDL; the one exception is
  promotion of an adopted table, recorded in the ledger). Enumeration value
  labels, predefined-item labels and the object's kind label never change; a
  kind label never disappears (promotion keeps it or assigns one).
  Never build a mechanism on the name as identity.

## Behavioural principles

1. **Think before coding.** Don't assume; surface trade-offs; say so when a
   simpler solution exists.
2. **Simplicity.** Minimum code; no features, abstractions or error handling
   nobody asked for.
3. **Surgical changes.** Change only what the task needs; keep the file's style.
4. **Goal, not process.** Define the success criterion, then verify it. Tests
   first where possible.
5. **No backwards-compatibility shims.** Pre-release: replace and delete the
   old path in the same change.
6. **Report, don't silently decide.** Uncertainty, conflicting sources, a
   needed deviation — report to the owner or the task architect.
7. Dead code outside your task — mention it, don't delete it.
8. **Rigor follows risk** (ADR-0153). Full rigor — tests a mutation turns red,
   the zone's review lenses — for security and rights, the database, loss or
   corruption of data. Normal rigor — behaviour tests against the spec — for
   scenarios a consumer meets. A rare edge case that only leaves a briefly
   stale screen or a redundant request and heals by itself gets one
   known-limitation line in its spec, not a test. The oracle is the spec,
   never "what `main` does now". A fork outside full rigor that one round
   does not settle becomes a known limitation with an issue; the block goes
   on. A defect class that comes back and shows in the form of code (a
   forbidden import, call, name or SQL shape) gets a static rule — a lint
   zone or a compiler diagnostic — not one more test per case; tests prove
   behaviour. How: skill `writing-tests`. Set rigor per task, not per block,
   and prefer the form a sibling project or common practice already uses. A
   plan larger than the change, or a second rewrite of the same mechanism,
   stops the work: look for the requirement that feeds it and report to the
   owner.
9. **One mechanism, sound requirements.** New code reuses the existing
   mechanism instead of writing a second copy. Before building or folding a
   mechanism, give each requirement and each variant its reason; one
   without a reason is a defect to remove, not a case to cover. A shared
   form may branch on the data it handles, never on which caller uses it —
   that is the wrong abstraction; keep the copies instead.

## Commands and gates

With agent-kit use its scripts (they read `.agents/kit.profile.json`): tests
`run-tests` (`unit` by default; `db` and `e2e` take a free stack of the
postgres pool), PR `pr-gate`, docs `doc`, Codex `codex-audit`. Without the
kit:

```bash
pnpm install                                   # pnpm via corepack
pnpm --filter <pkg> test [pattern]             # scoped; typecheck, lint the same way
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test   # what CI runs; locally only run-tests … --filter <file>; everything else runs in GitHub CI
pnpm format:fix
doc anchors && doc lint                        # after editing docs or skills, or moving a file
pnpm metadata:check                            # compile all metadata
pnpm build:packages && pnpm test:packaging     # packed tarballs in a scratch consumer
pnpm db:pg:start                               # postgres stack (SIMETRA_STACK=N picks the stack)
pnpm test:db:pg                                # the default DB suite
pnpm db:pg:stop
pnpm demo                                      # app template on the postgres stack
```

Stacks, the DB-run guard, run tags and what CI runs:
`.agents/skills/writing-tests/references/stacks-and-ci.md`.

- 🔴 **No `--` before a vitest pattern** with `pnpm --filter`: the pattern is
  silently ignored and the whole suite runs.
- **Stacks are shared** by every session on the machine. Start a stack only
  through its `pnpm db:*` command, never a global `docker compose`;
  never stop a stack you did not start; never
  drop stack objects your run did not create — report an orphan to the architect.
  Only an architect drops it, and only objects with that run's tag, after
  checking that no live connection or process carries the tag. A DB test
  leaves nothing behind and names its objects through the run-tag helpers.
- **Generated SQL** is verified by the generator's tests and fixtures, never by
  applying it to a live database from an agent.
- `tsc` is TypeScript 7; the `typescript` package is aliased to 6 for
  typescript-eslint — don't "fix" the aliases. Formatting belongs to Prettier.
  Strict TypeScript, no `any` — use `unknown` or a concrete type. Names: `camelCase`, `PascalCase` types,
  `UPPER_SNAKE_CASE` constants, `kebab-case` files.

## Git discipline

- 🔴 **Never add `Co-Authored-By`, "Generated with" or any other trailer** —
  commits and PRs are the owner's. The only exception is the author's own DCO
  `Signed-off-by` via `git commit -s`; an agent never adds it on its own.
- Commit only for a plan task, a block close, or when the owner asks. Push a
  block branch only through `pr-gate open --draft` when the architect's brief
  says so; never force, never `main`. Only the chief architect merges
  into `main`: writes `land-ok <sha>` on the PR, then runs `pr-gate land`. A line
  lead confirms its part of the PR; the chief architect accepts the PR.
- A fix branch mid-session starts from the **current** working branch, not
  `main`.
- No history rewrite on a shared branch without a backup ref; a commit you
  didn't make may come from a parallel session.
- Never stage build output, `temp/`, local snapshots or secrets.

## Reuse and licensing

- Copying code or adding an alpha, beta or 0.x dependency — read
  [CONTRIBUTING.md](CONTRIBUTING.md) first; allowed licences live only there.
- Never read NocoBase code. Check a licence in the source repository's
  `LICENSE`, not in package metadata.

## Documentation style

Applies to this file, `CLAUDE.md`, skills, BRD, README and specs.

1. **No counters and no completeness claims** — write the rule, or the command
   that recomputes the state.
2. **Code is the source; docs point, not copy.**
3. **One fact — one doc;** the rest link to it.
4. **Docs describe state; git holds history** — no phase narrative, PR numbers
   or "updated on" footers; a past incident stays only as a rule.
5. **Anchors without line numbers or SHAs;** run `doc anchors` after writing one.
   A code example only when the rule is unclear without it.
6. **Layers:** ADRs and mechanism documents — what and why, for as long as it
   holds; specs — a change while it is built; skills — how to do a task; code —
   the truth.

## Code research

Start from a question in words. Entry point `orient` (agent-kit):
`orient <Symbol>` (where it lives, who calls it), `orient --map "<topic>"`
(docs), `orient --plan <plan>` (plan anchors vs code). **An executor re-checks
its plan with `orient --plan` before starting.** Reviewers read freely and use
code tooling only for coverage. Without the kit: grep and read, and say so in
the report.

Review criteria per lens — `.agents/review-criteria.md`; skills —
`.agents/skills/<name>/SKILL.md`, loaded **before** implementing; library APIs —
current docs through tooling, not memory.

# Skill mappings - when working in these areas, load the linked skill file into context.

skills:

- task: "review landed work before merge: the Simetra criteria per lens (tiers, platform/consumer boundary, metamodel, generated SQL, test honesty, doc style)"
  load: ".agents/review-criteria.md"
- task: "add or change tests (unit, DB, pgTAP), write the test steps of a plan, or review test form"
  load: ".agents/skills/writing-tests/SKILL.md"
- task: "report a failure, refusal or diagnostic, add a platform event, touch a transaction body, or investigate a failure by requestId"
  load: ".agents/skills/tech-journal/SKILL.md"
