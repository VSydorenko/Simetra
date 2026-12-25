# CLAUDE.md — Simetra Claude Code guide

@AGENTS.md

> Project rules live in `AGENTS.md` (imported above: Claude Code reads
> `CLAUDE.md`, not `AGENTS.md`). This file holds only what is specific to
> Claude Code.

## Workflow

> **For the main orchestrating session only.** A subagent or a Workflow agent
> with a concrete task ignores the orchestration rules and does the task itself,
> without spawning further subagents unless its prompt asks for it.

- **Orchestrator + validator.** Delegate work that splits into independent
  parts, and small mechanical tasks when your own context is already long: each
  call re-reads it. Look up a point fact yourself. Use a Workflow only when the
  owner asks for one. Before you act on an agent's finding, check it against the
  code or the source it cites.
- **Model tiering is mandatory.** Every Workflow `agent()` gets an explicit
  `model` and `effort`: recon → Sonnet; analysis, verification, synthesis →
  Opus; trivial mechanics → low effort. Named agents take their model from
  agent-kit frontmatter (`researcher`, `code-reviewer` — Sonnet;
  `code-review-verifier` — Opus); raise `code-reviewer` to Opus for the
  `data-layer` lens and any lens on SQL, locks or rights.
- **Architectural quality, not workarounds:** propose solutions with a
  long-term rationale, not short-term hacks.
- **Committing agents run sequentially** on one checkout; never run the gates
  while an agent edits it.
- **Plans are self-contained** (skill `agent-kit:plan`): the executor has none
  of this conversation's context.
- A discussion (`agent-kit:discuss`) asks the owner only direction-setting
  questions; secondary details take a sensible default.
- Reviewing a parallel session's work: skip typecheck, lint and tests; review
  the code against the spec.

## Session roles
<!-- kit-onboard: keep -->

@docs/GOALS.md

Two architect levels (skill `agent-kit:architect`, reference "two-levels"):

- **`chief-architect`** leads the goals above and answers for them to the owner:
  splits a goal into blocks, writes the briefs, decides the forks, accepts and
  merges every PR (`AGENTS.md` § "Git discipline"), starts and closes the
  sessions. It merges no PR outside the goals without the owner's word; a red
  `main` is the exception.
- **Line leads** have a zone, never a goal or a queue: `lead-database`
  (metadata, rights, database updates, table migration), `lead-server`
  (documents, registers, object events, agent entrance), `lead-app` (client
  data, forms, lists, look). A lead gives requirements for its part before the
  plan and checks that its part of the PR is complete.
- A block runs in its own session, not as a subagent of an architect; the owner
  may enter any session.

## Commits

`AGENTS.md` § "Git discipline" applies; it overrides Claude Code's default
attribution (`.claude/settings.json` also sets it empty). The owner handing a
plan to `agent-kit:execute`, or asking to close a merged block
(`agent-kit:close-block`), counts as the request to commit that work.

## Memory

Memory files (`~/.claude/projects/.../memory/`) are local and outside git;
other harnesses and cloud sessions don't see them. Anything critical for the
work lives in committed files. Memory holds only machine state, Claude Code
runbooks, live state of unfinished tasks and the owner's working rules for this
machine's sessions — never facts that already live in specs or skills.

## Tools

- **Code graph:** `codebase-memory-mcp`, a user-level binary (no `.mcp.json` in
  the repo; exclusions in `.cbmignore`). 🔴 **Graph questions go through
  `orient`**; reviewers and verifiers use `Read`/`Grep`/`Bash` and run
  `orient <Symbol>` only to check coverage.
- **Library docs:** `context7`; published library code: `pkg-src`. An open
  question across several sources: skill `agent-kit:research`.
- **agent-kit** — the owner's plugin, installed per machine; its plugin map
  lists every stage → skill, agent, script; the project profile is
  `.agents/kit.profile.json`. The project has no agents or commands of its
  own; a kit gap becomes an issue with the label `pattern` in
  `VSydorenko/agent-kit` at once (form: skill `agent-kit:retro`, reference
  "contribute").
- **A new slash command** carries its guarantees in frontmatter, not prose:
  `disallowed-tools: Edit Write NotebookEdit` (no code),
  `disable-model-invocation: true` (human-only), `model: sonnet` (mechanics),
  `context: fork` + `agent: <type>` (subagent).

## Skills

Claude Code loads skills by their `description`; the skill-mappings block in
`AGENTS.md` is for harnesses without auto-discovery.

- **Repo skills** — only Simetra's own: `.agents/skills/<name>/` plus a
  relative symlink `.claude/skills/<name>` → `../../.agents/skills/<name>`.
- **Third-party skills** — installed per machine with
  `npx skills add <owner>/<repo> -g -s <skill> -y`; never commit them or a
  skills lock file. Cloud sessions see only repo skills — accepted on purpose.

Expected per machine: the agent-kit plugin with its scripts on `PATH`, the
`vitest` skill (`npx skills add antfu/skills -g -s vitest -y`) and
`codebase-memory-mcp`. Without them (a fresh clone, a cloud session) work by
`AGENTS.md` alone.
