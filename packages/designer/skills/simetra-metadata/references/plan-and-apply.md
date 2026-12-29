# The database: plan and apply

`plan` compares the live database with the metadata and writes
`plans/<from>-<to>.plan.json` next to the metadata directory (the directory
that holds `metadata/`); the database is only read. Its output shows drift
first, then each step with its class and lock level, then the `planHash`.
Show the plan to the owner before applying it.

The generated SQL grants to platform roles (`simetra_command`) that live in the
cluster, not in the database, so `plan` does not create them. Without one on
the target, `plan`, `diff` and `rehearse` refuse with
`plan.platform-role-missing`: run `simetra roles` once as a superuser
("Platform roles" in the people-and-rights reference). It only checks an existing
role; an unsafe shape (`plan.platform-role-shape`) is fixed by hand, not by
`roles`.

`apply` applies exactly that file in one transaction. It needs the `planHash`
of the reviewed plan, confirmation (`--yes`, MCP `confirm: true`), and in
`allow` the id of every step that drops data or relaxes a guarantee and
`drift` when the plan carries drift; the plan output says which items need
it. `rehearse` runs the plan and rolls it back, but still takes the same
locks as `apply`. It also builds the desired shadow database and proves on the
same connection that the catalog equals the desired state, so it holds the
plan's locks a little longer. A successful `rehearse` writes its report to
`plans/<from>-<to>.rehearsal.json` next to the plan.

Before the end of the transaction, `apply` and `rehearse` re-validate function
bodies and fire deferred constraints; an invalid constraint or index that the
desired state does not have is refused. An `apply.function-check-blind` warning lists
functions the check cannot see (another language, no `EXECUTE` for the role, a
trigger function without a trigger): nothing proved their bodies, so review
them by hand. The warning is expected for a function outside the folder whose `EXECUTE` you closed after a `plan.foreign-function-executable` refusal: do not grant it back for this check, `plan` would refuse.

Global default privileges of the applying role (`ALTER DEFAULT PRIVILEGES`
without `IN SCHEMA`) do not reach the objects of a plan: `apply` sets them to
the built-in ones for its steps and restores them in the same transaction. A
session changing an existing entry meanwhile waits and fails; one creating the
first entry of a kind commits, and the apply refuses with
`apply.default-privileges`. Let that session finish, apply the same plan again.

A plan file from an older tool version is
refused: rebuild it with `plan`. After a data-only restore or a
logical-replication move, reset the row version epoch (the row-version-epoch reference).

A promotion is planned only on a target that equals the state of the last apply.
Any difference, even on a table outside the promotion, refuses with
`plan.promotion-drift`, and `drift` in `allow` does not open it. Apply the commit
before the promotion first. **That apply revokes every grant the files do not
declare**, so move the writer to commands before it, or declare the grant in
`sql/` to keep it. `promote` itself refuses (`promote.write-path`) while any role
but the applying one can write the table: it names the role, the file and the
line. A table with inheritance children or partitions is refused too.

A right or grant option that neither the role nor `PUBLIC` has now on an existing
object needs its `access:` item in `allow` in every plan: `access:<schema>.<relation>`
(a table with its columns; a view or a sequence under its own name),
`access:function:<schema>.<name>` (every overload), `access:schema:<name>`,
`access:type:<schema>.<name>`; scopes a role change leaves without `fullAccess` need
`access:fullAccess:<hash>`. New objects and columns need none; a function that
replaces dropped overloads is not new. Review by hand: RLS policies, a function rename.

A promotion plan's `allow` also takes its listed `access:<schema>.<relation>`,
`remove:<schema>.<table>`, `repair:<schema>.<table>` (rewrites existing values
with the fill expression shown), `delete:<schema>.<table>.<constraint>` and
`update:<schema>.<table>.<constraint>` items.
A promotion is applied only with a valid rehearsal report: rehearse the plan on
a copy of the target with data first. Point the rehearsal at the copy through
the connection variable: `simetra apply --rehearse --database-url-env <VAR>`
on the command line, or an MCP server launched with
`simetra mcp --database-url-env <VAR>` (an MCP server's database is fixed at
launch). Make the copy from the target after the plan, restore it as the plan's
role with `pg_restore --no-owner`, on a server with the same PostgreSQL major
version, encoding and collation; otherwise the rehearsal is refused as not a
copy of the plan's target (`apply.target-changed`). Rehearsing on the target
itself is allowed, but it holds the target's locks for the whole run: make it
a deliberate choice of the owner, not a default. `apply` refuses without a
report (`apply.rehearsal-required`), with a stale one (`apply.rehearsal-stale`:
another plan, report format, server, ledger head, or not one row count per
promoted table), and when a table has rows on the target but none on the copy
(`apply.rehearsal-copy-empty`); it warns when the copy has fewer rows
(`apply.rehearsal-fewer-rows`) or when the statement timeout computed from the
report exceeds what Postgres accepts (`apply.rehearsal-timeout-unbounded`).

Which connection to use:

- Reads of the target (`introspect`, `diff`, `plan`) run in short read-only
  transactions and work through a transaction-mode pooler.
- The shadow database of `diff` and `plan` needs a direct or session-mode
  connection: it is created on the target's server from that connection, reached
  by name and loaded with session settings that a transaction-mode pooler is not
  guaranteed to keep.
- A long `apply` wants a direct or session-mode connection too: a pooler may
  cut the transaction with its own timeouts.

A changed plan file, changed metadata or a changed database refuses the
apply; plan again.

If `apply` reports `outcome unknown`, the connection was lost and the apply may or
may not have been committed. Never apply again blindly: look up the printed apply id
in the `apply_id` column of `simetra.ledger` first — a row means it was committed.
