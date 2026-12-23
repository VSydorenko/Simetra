# Deletion mark on subordinate rows

In a project with rights, `markDeletion` of a row also writes the mark, in the
same transaction, to every row below it: children in the hierarchy and rows of
catalogs whose `owners` name its catalog, at any depth. Clearing the mark spreads
the same way, including rows that were marked on their own. Marking unpublishes
those rows; clearing the mark does not publish them again. Each changed row runs
as its own `markDeletion` with its object's hooks. Do not write triggers or
hooks that cascade the mark.

The mark of a member does not cancel a pending invitation: clearing it, also
through an owner, lets the invitation be accepted again. Cancel an invitation
with `delete`.

Compiler diagnostics:

- `catalog.owner-cycle`: `owners` form a cycle, self-ownership included. Remove
  one `owners` entry of the cycle; for nesting inside one catalog use
  `hierarchyType`.
- `catalog.subordinate-unmarkable`: a catalog with `owners` has no
  `markDeletion` operation or its role forbids the mark, or a system rights
  catalog has `owners` or a hierarchy. Follow the hint of the diagnostic.

Command refusals; each rolls back the whole command:

- `command.forbidden`, `reason: "subordinate"`: a subordinate row that needs the
  change is invisible to the user or the user may not read or mark it: the user
  needs those rights on every such row, in every tenant that has one. The same
  reason comes when a hook of a subordinate row was refused a right, for example
  in `ctx.read` or `ctx.run`: the journal event `runtime.target-refused` has the
  original code and reason.
- `command.invalid`, `reason: "subordinates-too-many"`: more rows need the
  change than `MARK_TARGETS_MAX` allows for one transaction, all operations of a
  batch together (the limit may change:
  https://github.com/VSydorenko/Simetra/issues/1249). Mark in parts from the
  bottom up, one command per part: lower groups and subordinate rows first, then
  this row; a row that already has the requested mark is not counted. Phases
  that hooks start with `ctx.run` share the `BATCH_MAX` limit with these rows.

Other refusals raised while a subordinate row is being marked carry only `code`
and `reason`, without the row or the path.
