# Project setup

`simetra init` connects a project to the installed tools: it links the
package skills into `.agents/skills/` and `.claude/skills/` and writes the MCP
server entry for the chosen agents. Run it from the project root — the
directory the agent starts in, where `metadata/` lives.

When the agent starts in another directory (a monorepo root above the app),
name it with `--root`, or run `init` from there with the metadata directory as
the argument. The package is looked up from the metadata directory; the links
and configs go into the root, and the MCP entry names the metadata directory
relative to the root. A directory an own entry already names is kept. A
named metadata directory must exist, and on Windows it must be on the same
drive as the root.

```sh
pnpm exec simetra init
pnpm exec simetra init --root ..
pnpm exec simetra init apps/app/metadata
pnpm exec simetra init --agents claude,codex,cursor,vscode
pnpm exec simetra init --dry-run
pnpm exec simetra init --check --agents claude,codex
```

- Without `--agents` only Claude Code's `.mcp.json` is written. The skill
  links are made in both skill directories for every agent.
- The links and configs belong in git. In CI run `init --check` with the same
  `--agents`, `--root` and metadata directory: it exits 1 when a link or an MCP entry is missing or stale, and
  changes nothing.
- `init` never overwrites what it does not own: a skill directory with the
  same name, or a `simetra` MCP entry with another command, is left alone and
  reported as a note. Arguments you add to its own entry — `--read-only`, a
  metadata directory — are kept.
- A config `init` cannot read safely (JSON with comments, an ambiguous TOML
  table) stops the whole run with exit 2; nothing is written.
- After `pnpm up @simetrajs/designer` the links show the new skill content by
  themselves. A new skill or a moved binary is reported by `init --check`;
  run `init` again.

## Metadata check in CI

A pre-commit hook can be missing on a machine, so CI repeats the check, against
the main branch:

```sh
simetra compile --all --base origin/main
```

- The base is the common ancestor of the named commit and `HEAD` (one of them when
  branches were merged crosswise), so a branch does not answer for later changes
  of `main`. A forbidden change is refused however many commits ago it was made.
- Run it on every pull request, and on every push to the main branch with the
  commit before the push: that is the only check of a direct push and of two
  branches merged one after another.
- On the main branch itself `--base origin/main` compares `HEAD` with itself.
- CI needs the history: a shallow clone, an unknown commit or an empty value is
  `compile.base-unavailable` with exit code 2, never a silent pass. After a force
  push the commit before it may be gone: run the check by hand against another base.
- A metadata directory that is not in the base commit counts as new, with a
  warning. Move the directory in a pull request of its own, merged before other changes.

GitHub Actions, on `pull_request` and on `push` to the main branch, with
`"metadata:check": "simetra compile --all"` in `package.json`:

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0 # the common ancestor needs the history
# … install Node, pnpm and the dependencies …
- env:
    BASE: ${{ github.event_name == 'pull_request' && format('origin/{0}', github.base_ref) || github.event.before }}
  run: |
    # All zeros: the first push of a branch, there is no base yet
    if [[ $BASE =~ ^0+$ ]]; then
      pnpm metadata:check
    else
      pnpm metadata:check --base "$BASE"
    fi
```
