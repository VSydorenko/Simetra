# Simetra review criteria — per lens

The project criteria file for the agent-kit `landed-review` skill (profile field
`review.criteria`). The procedure — scale, lenses, verification, report — is
the skill's; this file holds only what is specific to Simetra.

## Project notes

- **Prototype vs target.** The packages in this repo are a prototype; the
  target is the platform spec,
  `docs/superpowers/specs/2026-09-24-simetra-platform-design.md` (tiers T0–T6).
  Pre-existing prototype divergence from the target is outside the boundary.
  What the diff *adds* is judged by the rules below, which say when target
  rules apply and when prototype rules do. Judging the prototype by the target
  (the prototype generator not emitting RLS) is not a finding; new target-tier
  code copying a prototype convention the spec replaced is one.
- **`drift` starts with the guards.** Run `doc anchors` (dead paths, `§`
  pointers) and `doc lint` (duplicated blocks, skill limits); then look for
  what they cannot see: claims that lie rather than point.
- **`data-layer` here covers** metamodel invariants (Zod as source of truth,
  standard attributes, the Ref model, naming), generated DDL/RLS/triggers/
  grants, identifier and literal escaping, identity and rename safety, write
  patterns.
- **Sensitive code** — generated DDL, RLS templates, grants, schema plans, the
  metamodel's public contracts, tier boundaries — gets all relevant lenses plus
  `history`, and two independent verifiers per `blocker`.
- **React memoization changes are not gated.** A diff that adds or removes
  `useMemo`/`useCallback` or disables `react-hooks/*` rules is caught by
  neither lint nor tests in this repo. Until a compiler cache-size gate exists
  here, a claim that such a change is performance-neutral is **NOT COVERED**,
  not accepted on reasoning.

## Criteria per lens

Contents: how to apply these rules · `architecture` · `data-layer` (metamodel,
physical naming and SQL, target schema engine) · `test-honesty` · `drift`.

**Load when** your lens is `architecture`, `data-layer`, `test-honesty` or
`drift`. `correctness` and `history` do not need this file.

This file says **what to check**. How the platform works lives in the platform
spec, `docs/superpowers/specs/2026-09-24-simetra-platform-design.md` (cited
below as "spec §N"), and in the code named in each row; the code is the truth.
A contradiction between code and a doc is itself a `drift` finding.

### How to apply these rules

Simetra is a general metadata platform for any business application, in the
spirit of 1C:Enterprise; MetaHub is its first consumer, not its goal. The
packages in this repo are a **prototype**; the target is the tier layout of the
spec, and spec §14 decides the fate of the packages it names (a package it does
not name has an open fate — the owner decides). Two rule sets follow from that:

- **Target rules** (marked *target*) apply to new platform code, to code moving
  into a tier, and to anything the diff presents as the new mechanism.
- **Prototype rules** (marked *prototype*) are what the current code enforces;
  they bind diffs that change prototype packages while those packages exist.
- Pre-existing prototype divergence from the target is **outside the boundary**
  (confidence 0). A diff that *copies* a prototype convention into target code
  where the spec replaced it is a finding.

### Lens `architecture`

| Check | Defect signal | Model |
| --- | --- | --- |
| imports go downward (*target*) | a tier imports a higher-numbered tier (T0 `model`, T1 `compiler`, T2 `schema`, T3 `server`, T4 `data`, T5 `ui`, T6 `shell`); a tier boundary crossed with no lint zone and negative test covering it | spec §3.1 |
| package direction (*prototype*) | a package imports a package that depends on it; `simetra/model` gains any workspace dependency | each package's `package.json` |
| core stays pure (carries into T0) | T0 `simetra/model` gains a runtime dependency other than `zod`, or its non-test source imports anything but `zod` and own modules (React, `node:*`, `fs`, `process`). The lint holds it; look for a bypass: dynamic `import()`, a new dependency in `packages/simetra/package.json` that T0 imports. Tests may read fixtures with Node APIs | `packages/simetra/eslint.tier-zones.js` |
| client/server split (*target*) | a server entry point or secret reachable from a client entry or the browser catalog; a static import of an implementation into runtime registration instead of a lazy thunk | spec §3.1, §3.3 |
| platform/consumer boundary | platform code names a consumer's concepts (tenant kinds such as company or hub, billing, role archetypes); scope hard-coded instead of the "scope kind + id" pair the application defines; a single-tenant application forced to declare scope; a spec, plan or goal that sets a policy the application must decide (release or deployment time, retention period, business rule), or whose requirement does not hold once the consumer's name is removed | spec §1, §2 (Р10); `AGENTS.md` "Platform / consumer boundary" |
| public repo hygiene — `blocker` | a consumer's private detail committed: real project refs, deployment or infrastructure IDs, tenant or customer names, private domains, secrets, dumps of a consumer's schema | spec header |
| module boundary (*target*) | a module writes to an object it does not own other than through the owner module's command; a generated command without the owner runtime guard | spec §9 (Р15) |
| compiler is the only door (*target*) | code below the compiler reads raw `*.meta.json`; a second loader or validation path beside the compiler | spec §2 (Р3), §5 |
| JSON/module line (*target*) | executable behaviour placed in JSON, or tool-editable facts buried in module code | spec §4 |
| no dual code path | "old + new" mechanisms live in parallel, a migration left half done, dead code left behind | `AGENTS.md` |
| messages for agents | a new or changed consumer-facing message (error, refusal reason, diagnostic, lint, CLI) lacks one of: what is wrong, the rule, the exact fix, a stable code; a fix that names a removed form or does not work for some input that reaches the refusal | `AGENTS.md` "Messages for agents" |
| no investment in a dead path | new features or abstractions added to a package spec §14 slates for deletion, unless the task asked for it; fixes that keep gates green are fine | spec §14 |

### Lens `data-layer`

#### Metamodel (*prototype*, verified in `packages/simetra/src/model`)

| Check | Defect signal | Model |
| --- | --- | --- |
| Zod is the source of truth | a hand-written type duplicating a schema shape instead of `z.infer`; a schema or enum re-declared outside T0 instead of imported from `simetra/model`; `z.any()` in a schema; where `z.infer` is impossible, a one-way `z.ZodType<T>` annotation instead of the two-way `SchemaMatchesType` guard | `packages/simetra/src/model/schemas/` |
| standard attributes derive from the kind | standard columns listed by hand in a generator or UI instead of reading the kind registry (`standardColumns`); standard attributes persisted as user attributes; anything but title and description overrides stored for them, or an override keyed by a name the kind does not declare accepted silently | `packages/simetra/src/model/kinds/` |
| SQL unit identity and order (P2 spec §8.3) | a routine identity that depends on how an argument type is spelled (`int` vs `int4`, `pg_catalog.` prefix) instead of its canonical form; a grant or comment target left unqualified while the object it names is qualified by the file's schema; the name a statement creates collected as a reference to itself (false cycles between same-named objects in different schemas); a grant or comment ordered before the domain, type or index owner it names; a CTE name hiding a same-named relation outside its scope (inside its own non-recursive body or in an earlier CTE); a new SQL unit class, model table, enum type, index or key name, or movement wrapper that does not register its Postgres namespace (`pg_proc`, `pg_class`, `pg_type`) through the one conflict mechanism, so two classes may silently share a name (`sql.namespace-conflict`); an identity key joined from raw name parts with `.` instead of `qualifiedName` (`packages/simetra/src/compiler/sql/identity.ts`): a dot inside a quoted name collides | `packages/simetra/src/compiler/sql/units.ts`, `packages/simetra/src/compiler/sql/dependencies.ts` |
| `CustomTable` column references (P2 spec §8.2) | a column, key, index or FK target of a `CustomTable` resolved by name in stage 3 or 4 instead of read from the stage-2 reference index; a rename of an element such a column points to that changes the table's canonical fragment or is invisible in the index | `packages/simetra/src/compiler/stages/identity.ts` |
| one Ref model | a new per-kind reference type; a `Ref` attribute with both `ref` and `allowedTypes`, or neither; `ref`/`allowedTypes` on a non-`Ref` type; `parent_id` modelled as a Ref; a schema-level list of "referenceable kinds" — whether a kind can be referenced is the registry's `referenceable` fact, checked by compiler stage 4 (`reference.not-referenceable`, `reference.custom-table-key`) | `packages/simetra/src/model/schemas/value-type.ts`, `packages/simetra/src/model/schemas/metadata-ref.ts`, `packages/simetra/src/compiler/stages/integrity.ts` |
| register field roles | dimensions, resources and attributes merged or bypassed; an accumulation-register resource that is not `Integer` or `Numeric` | `packages/simetra/src/model/schemas/accumulation-register.ts` |
| names and reserved words | a new name-bearing field with its own regex instead of the name schemas (`objectNameSchema`, `elementNameSchema`, `physicalNameSchema`); name uniqueness or naming style enforced in a Zod schema — those are compiler diagnostics (stage 2 for logical names, stage 4 for physical names); a reserved word in `physicalName` treated as an error — it is the stage-4 warning `physical.reserved-word`; SQL restrictions applied to logical names | `packages/simetra/src/model/schemas/identity.ts`, `packages/simetra/src/compiler/stages/identity.ts`, `packages/simetra/src/compiler/stages/integrity.ts` |
| deterministic files | a metadata file written without the canonical formatter, or key order taken from anything but the registry's `keyOrder`; output that depends on insertion order; volatile data (timestamps, checksums) written into metadata files | `packages/simetra/src/model/format.ts` |
| canonical fixtures | a formatter change without a case in its tests; a fixture or expected file that the formatter would rewrite | `packages/simetra/src/model/__tests__/format.test.ts` |
| every field has a consumer | a metamodel schema field (new or changed) that no compiler stage, contract, presentation block or codegen reads; the field ratchet loosened to pass: a new exception, a hash or bulk walk counted as a read, a kitchen-sink fixture that leaves the field unset | `packages/simetra/test/field-ratchet.test.ts`; P2 spec §8.6 |
| posting expressions and movement queries | a movement expression handled by anything but the AST from the expression parser (a regex, string splicing, a second walker that bypasses the AST and its position-carrying errors); the grammar widened in the translator or stage 4 but not in the parser and its tests; a movement that writes a shell-filled column (recorder, line number, activity, scope carrier, singleton key) instead of leaving it to the post shell; a movement-query block whose result columns differ from the ones derived from the register, or two sources of movements for one register | `packages/simetra/src/model/posting/parse.ts`, `packages/simetra/src/compiler/movement-functions.ts`, `packages/simetra/src/compiler/movement-blocks.ts` |

#### Physical naming and SQL

| Check | Defect signal | Model |
| --- | --- | --- |
| platform install is derived ([ADR-0095](../docs/adr/0095-platform-tables-are-snapshot-tables.md)) | a platform table of schema `simetra` (other than the apply state) created outside the physical snapshot; a reader that reads `origin.objectId` without telling the origin shapes apart; a reader (reverse generation, diff, explain) that recognises platform tables, units or grants by a hand list of names instead of `platformInstall` | `packages/simetra/src/compiler/platform/install.ts`, `packages/simetra/src/model/physical/snapshot.ts`, `packages/simetra/src/compiler/platform/` (the by-content helper) |
| platform by content | a unit or table taken as platform by its target or identity, not by its content matching the install unit | `packages/simetra/src/compiler/platform/` (the by-content helper) |
| physical snapshot is the model's (*target*) | a table, column, key, constraint or index shape derived outside compiler stage 3; a derived constraint or index name built by hand instead of the Postgres algorithm (`chooseConstraintName`, `makeObjectName`); a type string not in `format_type()` form | `packages/simetra/src/compiler/stages/model.ts`, `packages/simetra/src/model/physical/` |
| scope keys (*target*) | a scoped object's table without its scope column; a reference between scoped objects of one scope kind without the composite `(scope, id)` FK (plain by design: a root target, with `crossScope`, and a same-kind `CustomTable` target without `UNIQUE (scope, key)`; without a key at all: an array, a polymorphic reference and an owner with several `owners`; the tenant of that `CustomTable` target and of the forms without a key is checked only by the command kernel, `referenceViolations`); a reference across scope kinds or from an unscoped object accepted without `crossScope`; a same-scope check written by hand in code, a trigger or a policy where the key can hold it; a root-key rule or a cross-scope reference rule decided outside compiler stage 4, or a declaration or duplicate-root rule decided outside stage 2 | `docs/architecture/scope.md`; `packages/simetra/src/compiler/stages/integrity.ts`; `packages/simetra/src/compiler/stages/identity.ts` |
| verbatim SQL (*target*) | a statement in a `.sql` file accepted without passing the statement-class gate, or the gate widened without a reject test | `packages/simetra/src/compiler/sql/units.ts` (rule `sql.statement-not-allowed`) |
| escaping (*target*) | a metadata identifier interpolated into SQL without `quoteIdent` | `packages/simetra/src/model/physical/` |
| generated platform families | a new generated function family or platform unit in schema `simetra` without a fate record in `compiler/adoption-fate.ts` and a case of the adoption corpus (designer `round-trip`, `adoption-fate-*` tests); a model-dependent function body in `simetra` instead of a shared fixed function with the facts in trigger arguments; a trigger `WHEN` that reads a column whose type can change while the trigger text does not (Postgres refuses `ALTER COLUMN TYPE` under it) | `packages/simetra/src/compiler/adoption-fate.ts`; P2 spec §9 |

#### Schema engine and data runtime (*target*)

| Check | Defect signal | Model |
| --- | --- | --- |
| identity (Р4) | objects or attributes matched by name where a UUID exists; an id regenerated, reused, or assigned anywhere but at creation | spec §2, §6.2 |
| name ≠ column (Р5) | a rename that emits DDL; `physicalName` re-derived from the current name instead of assigned once | spec §2, §7 |
| write pattern is a property of the kind | one entity written both through the collection and through RPC; an optimistic-pattern table with `DEFAULT` on `id`; a server-pattern document whose `id` the client generates | spec §4 |
| command is one transaction (Р21) | a write that reaches the database outside `runCommand`; a nested `runCommand`; claims or role set without `LOCAL`; a write function with `EXECUTE` for an API role; a hand-written lock order instead of the generated one; a switch of `simetra.command` in generated SQL that does not reset and restore the phase settings (`simetra.number_prefix`) — a rule stated "at every context switch" is checked on every T1 generator, not only in T3 | spec §8.4, §6.7; `docs/architecture/write-core.md` «Порядок замків» |
| empty value and required (Р22) | a sentinel "empty" value instead of `NULL`; a key equality on nullable columns written with `=` instead of `IS NOT DISTINCT FROM`; `required` of a document attribute or tabular-section row rendered as `NOT NULL` instead of the posting-shell check (and header `CHECK (NOT posted OR …)`); a register dimension forced `NOT NULL` without `required`; a `CHECK` meant to reject a missing value whose expression can be `NULL`, without `IS NOT NULL` or `IS TRUE` (a `NULL` result passes the check) | spec §4; P2 spec §5, §7 |
| document lifecycle (Р24, Р25) | a number or code assigned at posting instead of first write, or outside the counter table's transaction; a posted document changed other than through a reopen under the `unpost` right that is posted again in the same transaction (by the server after the `update`, or by a later `post` of the batch), or `posted` moved by anything but the `post`/`unpost` kernels under their context (`docs/architecture/posting.md` «Операції й пакет», «Незмінність проведеного»); a catalog or document table without `version`, or a command that writes without the expected version | spec §4 |
| RLS template form | a generated scope, permission or ownership predicate in correlated per-row form instead of `column = ANY(ARRAY(SELECT fn()))` over a `SETOF uuid`, `STABLE` function; a new template without the EXPLAIN test | spec §6.8 |
| grants (Р14) | reliance on provider default privileges; a grant or `EXECUTE` that is implicit; a user-reachable `SECURITY DEFINER` function without a fixed `search_path` or without its own membership check | spec §6.7 |
| zero-downtime changes | a destructive change not explicitly allowed; a new required attribute or type change applied in one step instead of expand → contract | spec §6.6, §7 |
| accumulation registers (Р26) | balances computed by window-function views over the whole movement history instead of the derived tables (`_turnovers_month` for both kinds, `_totals` for the balance kind); a derived-table key declared as a PK instead of `UNIQUE NULLS NOT DISTINCT`; a totals trigger per row instead of per statement with transition tables, or an upsert without a sorted key order; a virtual table without the recorder boundary parameters; a month bucket computed outside the project time zone; a virtual-table function with `SECURITY DEFINER`, any `SET`, `STRICT`, or an unqualified operator, type or collation (stops inlining or follows the caller's `search_path`); month membership not computed with the `turnovers_month` key expression (`date::timestamp AT TIME ZONE` splits an ambiguous midnight); measures typed as the resource instead of the widened type; an index or default expression in the snapshot not in the canonical non-pretty `pg_get_indexdef` print the designer extracts (a perpetual change in every plan) | spec §4; P2 spec §7 |
| writes | a browser write outside generated or explicit server commands; a Server Function source that serializes data before authorizing it | spec §8.3, §8.4 |
| input arrays | an array of a command or read input without `.max` in its T0 schema, or with a quadratic duplicate check; a statement with one parameter per element that can pass the limit of 65,535 parameters of one Postgres `Bind` | `deleteIdsSchema` in `packages/simetra/src/model/runtime/operation.ts` |
| privileged posting path ([ADR-0155](../docs/adr/0155-privileged-posting-bounded-by-document.md)) | a function of the path (`<doc>_post_movements`, `<doc>_unpost_movements`, `<doc>_<reg>_balance_check`) without `SECURITY DEFINER`, `row_security = off` and `search_path = ''` together, with `EXECUTE` for any role but `simetra_command`, or without its own check of the phase context and the action right; a privileged write, delete or read not bounded by the document in the generated SQL (its own recorder, its touched keys); a control-read key taken from T3, a hook or the client instead of the document's touched-key set; a user value that reaches the movement query other than through the document id parameter; a boundary without a DB case that its mutation turns red | `docs/architecture/posting.md` «Привілейований шлях», «Події й читання для контролю», «Інваріанти» |
| posting locks | the totals trigger skips a touched key with a zero delta (the key stays unlocked until `COMMIT`); a lock taken outside the one order of `docs/architecture/write-core.md` «Порядок замків», or keys not sorted; a lock-order claim without a unit oracle on the generator's order and a DB case with swapped keys (`writing-tests` §2); a client round-trip or external I/O between the totals lock and `COMMIT` | `docs/architecture/write-core.md` «Порядок замків»; `docs/architecture/posting.md` «Порядок замків»; `docs/architecture/registers.md` «Тригер підсумків» |
| row shape in generated plpgsql | a row of a model table built from its composite type without the table in the statement's range table: `(NULL::<tbl>).*` is proven stale (a warm session keeps the column set it analysed before `ALTER`). `jsonb_populate_record(NULL::<tbl>, …)` into a table-typed variable takes the new typmod after a committed `ALTER COLUMN TYPE` on PG17; its column-shift behaviour outside the catalog `_save` kernel and `v := NULL::<tbl>` are not yet probed (#678). The proven form reads the template from the table (`SELECT n.* INTO … FROM <tbl> n WHERE false`); a field assignment into it keeps the old typmod until the deploy re-issues the function (promotion spec §7.2). A row is built by name without a JSON intermediate: a JSON round trip changes values (`posting-json-values.db.test.ts`). A one-column `RETURNS TABLE` is a scalar for `to_jsonb(t)`: project rows with `jsonb_build_object` over catalog columns. A new form gets a warm-session DB case in both variants (one session; A warms, B alters and commits, A runs again) | `docs/architecture/posting.md` «Ядра проведення»; `docs/superpowers/specs/2026-10-06-promotion-design.md` §7.2; `docs/research/reviews/movement-row-review-2026-12.md`; `packages/simetra/test/db/posting-warm-session.db.test.ts` |
| catalog compatibility judge ([ADR-0159](../docs/adr/0159-host-catalog-compatibility-judgement.md)) | a judge rule softer than the comparison the wire already makes — a subset rule over fields that a hash compared by equality covers is unreachable; two overlapping guards without one case each in which the earlier guard passes (equal hash), so the second guard's mutation is never red alone; a rewrite of a dedupe or normalisation (one field over two physical columns) without a case that feeds it such input | `packages/simetra/src/model/runtime/catalog-compatibility.ts`; `docs/architecture/server-command.md` «Старт рантайму» |

### Lens `test-honesty`

| Check | Defect signal |
| --- | --- |
| nothing silenced to go green | `.skip`, `.only` or `.todo` added; an assertion deleted or loosened; a threshold lowered; a file excluded from test, lint or typecheck config |
| no suppressions | `@ts-ignore`, `@ts-expect-error`, `eslint-disable` or `as any` added to pass a gate; an unavoidable one without a Ukrainian comment saying why |
| schema changes carry tests | a new or changed Zod schema without accept and reject cases in core's tests (one table-driven test per schema, not a case-by-case restatement) |
| test form | new or changed tests break the `writing-tests` skill: a DB test with no reason the unit level cannot give, metadata spelled inline or copied between files instead of a fixture builder, near-identical `it` blocks instead of a table, message text asserted outside the message catalog tests, a test of a temporary process state |
| guard tests | a new or changed test that scans source breaks the guard contract of `writing-tests` §2: a target matched by name or text, a ban list instead of an allow list, no positive control, a hand-kept inventory, no stated boundary; a deliberate bypass in a scratch file is not a major |
| generated SQL assertions | `toContain` on a fragment proves presence, not the statement; mutate the generator branch and confirm red |
| tests do not time the machine | an assertion that depends on wall-clock speed or contention |
| leftovers and lost filters | debug code left in a committed test (`console.`, a probe `SAVEPOINT`, `writeFileSync`); a test of a rewritten derivation not diffed against the merge base for a dropped dedupe, filter or order |

### Lens `drift`

Documentation style, per `AGENTS.md`:

- no counts and no completeness claims — they rot silently;
- the code is the source of truth; a doc points at it instead of copying lists;
- one fact lives in one doc; the rest link to it;
- a doc states the current state; history belongs to git — no dates, phase
  narrative, PR numbers or version footers;
- anchors name files and sections, never line numbers or SHAs; an example shows
  the shape, not a copy of code;
- three layers: specs say *what and why*, skills say *how to do a task*, code is
  the truth; a model retold in a skill or a recipe in a spec is a duplicate.

Language placement, per `AGENTS.md`: the harness itself, README, public API
names, JSDoc on exported API, package skills, CLI and validation messages in
English; specs, plans, BRD, roadmap and code comments (which explain why) in
Ukrainian; commit descriptions in Ukrainian after a Conventional Commits prefix. Formatting is Prettier's (`.prettierrc`), never a
finding.
