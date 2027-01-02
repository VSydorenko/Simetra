# The database: plan and apply

## Contents

- [Plan, apply and rehearse](#plan-apply-and-rehearse)
- [Rehearse a plan that moves a table group](#rehearse-a-plan-that-moves-a-table-group)
- [Which connection to use](#which-connection-to-use)

## Plan, apply and rehearse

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
A promotion is applied only with a valid rehearsal report (for a plan that moves
a table group, see the next section instead): rehearse the plan on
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

## Rehearse a plan that moves a table group

`simetra apply <plan> --plan-hash <hash> --rehearse --yes` makes a temporary copy of
the target with its rows on this machine (docker needed), runs the whole plan on
it, rolls back and removes the copy. The target is only read. Rehearse, read the
output, then apply.

1. **Use a direct or session-mode connection** to the target: `pg_dump` sets
   session settings, and a transaction-mode pooler would leave them to other clients.
2. **Do not change the schema of the target while it is being copied.** The
   copy holds `ACCESS SHARE` on the tables: an `ALTER TABLE` waits for it, and
   ordinary queries wait behind that `ALTER TABLE`.
3. **Run a large database from the command line, not over MCP.** An MCP client
   cuts a call at its own limit, often 60 s. The copy is then removed and there
   is no report.
4. **Fix the row findings.** Each one names the table, the field, the count and
   the first rows with their old values. Findings of kind `loss` and
   `missingJoin` may be accepted instead; any other kind stops the rehearsal.
   The block "for information" after them is not a defect and needs no consent:
   `changed` — the expression gives another value than its old column;
   `unnumbered` — rows without a number, each gets one at its first change;
   `renumbered` — records whose lines get new numbers. Compare it with what the
   description should do.
5. **Read "who sees how many rows".** It compares by row key what each user and
   the guest read directly from each table before and after the move. Users who
   see new rows come first. It is information: nothing asks for consent, so check
   the access rules yourself. "Not checked" and "not counted" are not zero.
6. **Apply** with the printed `--allow` list. Each accepted loss needs its item
   `loss:<schema>.<table>.<column>`; the rehearsal itself does not ask for it.

The temporary copy does not hold the passwords, sessions and tokens of the
sign-in provider. It does hold your own tables with passwords or sessions when
the plan's boundary covers them. It never leaves this machine, and its server has
no network.

If docker or the machine stops in the middle, the data of the copy can stay in an
unnamed volume. Find it by its time of creation and remove it:

```bash
docker volume ls --quiet --filter dangling=true | xargs -r docker volume inspect --format '{{.CreatedAt}} {{.Name}}'
docker volume rm <volume>
```

### Your own copy

If the database is too large for this machine or docker is not available, make
the copy yourself **after** the plan, on a server with the same Postgres major
version and system image:

```bash
pg_dumpall --roles-only --no-role-passwords -d "$TARGET" | psql -d "$COPY_SERVER"
psql -d "$COPY_SERVER" -c 'CREATE DATABASE <copy> TEMPLATE template0 OWNER <role of the plan>'
umask 077
pg_dump -Fc -d "$TARGET" -f copy.dump --no-subscriptions --no-large-objects \
  --exclude-table-data='better_auth.[^u]*' \
  --exclude-table-data='agent_oauth.*' \
  --exclude-table-data='simetra.(invitations|principal_keys)'
pg_restore -l copy.dump | grep -vE '^[0-9]+; [0-9]+ [0-9]+ USER MAPPING ' > copy.list
pg_restore --exit-on-error -L copy.list -d "$COPY_ADMIN" copy.dump
rm copy.dump copy.list
simetra roles --yes --database-url-env COPY_ADMIN
simetra apply <plan> --plan-hash <hash> --rehearse --yes --copy-url-env COPY
```

`COPY_ADMIN` is the address of the copy for a superuser of its server; run
every command before `simetra apply` as a superuser. `simetra roles` adds the template the rehearsal
builds its shadow database from; without it the rehearsal refuses. "role already
exists" in the first command is expected. In `CREATE DATABASE`, repeat the
encoding, the locale and its provider of the target. `COPY` in the last command is
the name of a variable with an address that acts as the role of the plan. One
answer names every mismatch of the copy, each with the command that fixes it;
repeat the last command after the fixes. Dump the whole database in one
`pg_dump`: a copy with fewer rows proves less.

What stays out of the copy, because it must not leave the target and the rehearsal
does not need it:

- Rows with passwords, sessions, tokens and hashes of login keys. Of the sign-in
  provider's schema only the table `user` keeps its rows; if a plugin added another
  table whose name starts with `u`, exclude it too.
- Replication subscriptions: their connection string holds a password, and
  `DROP SUBSCRIPTION` on the copy could drop the slot the target uses.
- `USER MAPPING`: the password of a foreign server. `pg_dump` has no switch for it,
  so the list leaves it out of the restore, but `copy.dump` still holds it: remove
  the file as shown.

What the copy does get, and may hold keys: the `OPTIONS` of foreign servers and
foreign tables, and the settings of `ALTER ROLE … SET`. Check them yourself and
clear the secret ones on the copy. The copy also holds names and emails, so protect
its server as the target and drop the copy after the rehearsal.

## Which connection to use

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
