# Agents over MCP

Contents: launch flags; data of the development database (connect, flags,
examples, tabular section arrays, records of a register, the database marker,
limits).

`simetra mcp` serves the tool catalog to an agent over stdio. `simetra init`
writes its entry in the MCP client config; flags added to that entry's `args`
are kept on the next `init`.

## Launch flags

- By default the write tools change files in the served directory, under the
  same rules as the CLI: the metadata is in git, and nothing is written unless
  the result compiles. `--read-only` is a flag of `simetra mcp` only; the CLI
  has none (preview with `--dry-run`).
- With `--read-only` every tool is still listed, but a write tool is refused
  with a hint to remove `--read-only` from the server's args. Ask the owner
  before restarting the server without it.
- `apply` and `roles` write to the database only when the server runs with
  `--allow-database-write`; without it they are refused with a hint to add
  the flag. Ask the owner; never add it yourself. `--read-only` refuses
  `plan` and `apply` too: they write their files under `plans/`.
- `plan` and `apply` have no `dryRun`: review with `plan`, and check on the
  database with `rehearse`.

## Data of the development database

`data-read` and `data-command` read and change application data through the
same runtime commands as the application server, as the user named by `--as`
and with that user's rights. `--agent <uuid>` only records the agent in the
session (`act` claim); it grants nothing. Use them to seed test data, to
check what different users may see and do, and to reproduce a bug.

These tools form no reports. An agent of the application does it with its own tools
`describe` and `report`. A field the report does not declare it names by a path
`<dimension id>/<attribute id>/…`: `describe` of the report gives the first ids
(`roots`) and the rule (`path`), `describe` of an object the `id` of its attributes.
A field with `with: [{ field }]` puts more fields in the same row ("Product, Unit"), so in
the answer a row is inside the nearest row above it with a shorter `node`, not with a shorter `key`.
A field of the tree it sends may have `order` and `filters` of its own: they act on the
rows of that field, `filters` on everything inside it too, and the rows above count all.

The owner turns them on by adding flags to the server's `args` in the MCP
client config; `simetra init` does not add them, because the user and the
variable are the owner's choice. The CLI takes the same flags per call:

```sh
pnpm exec simetra mcp --data-url-env SIMETRA_DEV_DATA_URL --as <user-uuid>
pnpm exec simetra mcp --data-url-env SIMETRA_DEV_DATA_URL --as <user-uuid> --allow-data-write
pnpm exec simetra data-read '{"query":{"object":{"kind":"Catalog","name":"Currency"},"limit":50}}' --data-url-env SIMETRA_DEV_DATA_URL --as <user-uuid>
```

- The variable holds the connection string of the runtime login role
  `simetra_runtime` (the platform gives it no password: the owner sets one on
  the development database). A login that is a superuser, bypasses RLS, or
  belongs to the migrator is refused.
- Without `--data-url-env` and `--as` the data tools are refused with a hint;
  there is no default variable.
- `--allow-data-write` (MCP only): without it `data-command` is refused with a
  hint. Ask the owner; never add it yourself. The CLI writes data without it:
  the person who runs the command is the decision. `--read-only` refuses
  `data-command` and keeps `data-read`.
- `--allow-rights-write` (MCP and CLI): without it `data-command` refuses to
  write the rights catalogs (roles, role assignments) and to create a scope
  root whose creator receives a role. Membership catalogs are written without
  it, under the rights of `--as`; active membership is what makes a role
  assignment effective, so writing membership still changes who holds rights.
  The rights journal records only the user, not the agent, so keep this
  permission off unless you accept that.
- An object with a module (`<Name>.module.ts` next to its `.meta.json`) is
  refused with `command.invalid`, reason `object-module`, until a later
  version: the tools do not load modules, so its hooks would not run. Run
  such a command through the application.
  `markDeletion` also writes the subordinate rows, so it is refused the same
  way when any catalog that may hold them has a module; `object` names it.
  Which rows are subordinate, the limit and the refusals: `SKILL.md`,
  "Folders and the deletion mark on subordinate rows".
  Creating a scope root whose creator receives a role (with or without
  `creatorMember`) also inserts the creator's membership row, so it needs both
  `--allow-data-write` and `--allow-rights-write`, and it is refused the same
  way when the membership catalog of that scope kind has a module.
- Every call compiles the directory and checks it against the applied model.
  When the directory needs something the applied model lacks (a new object,
  attribute or section, a changed column), the call gets
  `command.model-mismatch` until you `plan` and `apply` it.
- A runtime refusal comes back as `error` with a `code` (and a `reason`);
  `BigInt` values come as decimal strings and may be passed back as strings.
  `DateTime` values come in UTC as `YYYY-MM-DDTHH:MM:SS.ffffffZ`.
- `data-command` returns `{ operations, changes, epoch }`: one element
  `{ row, previousVersion, writtenVersion }` per operation, in input order.
  `row` has the shape of a card read (the tabular sections that the operation
  wrote come under `row.tabularSections.<name>`) and is `null` for an operation
  without a visible row. When a section you sent in an `update` of a posted
  document is absent, a hook changed the row after the save: read the row
  again before you send its lines. `previousVersion` is the version before the operation,
  `writtenVersion` the one the operation left; each is `null` when there is
  none. Migrating from the old result:
  `{ rows, previousVersions, reconciliation, changes, epoch }`
  is now
  `{ operations: [{ row, previousVersion, writtenVersion }], changes, epoch }`.
  `result.rows[i]` is `result.operations[i].row`,
  `result.previousVersions[i]` is `result.operations[i].previousVersion`,
  and `writtenVersion` is new. `reconciliation` is gone without a replacement:
  a refused check comes as `command.conflict`, not as a field of the result.

The input schema of `data-read` lists every form of a query with its keys and
its meaning; an example of each follows the rules below. A form is picked by
its keys, and a key of another form is refused. `register` is
`{ kind, name }`; moments are ISO with a time zone.

The result is `{ rows, included?, ownerVersion? }`, `{ count, capped? }` or
`{ groups: [{ key, count, sum? }] }`; a count stops at 10000 and then comes
`capped`.

Groups give totals without reading the rows:

- `groupBy` names up to 4 different attributes that take `eq` and are not
  lazy; the key and the version are not groupable. `[]` is one total row over
  the whole selection. `sum` names 1 to 16 different `Integer`, `SmallInt`,
  `BigInt` or `Numeric` attributes that are neither arrays nor lazy. A refused
  name is `command.invalid` with `path` (`groupBy.<i>.attribute`, `sum.<i>`),
  and reason `lazy` for a lazy attribute.
- Groups come whole or the read is refused with `command.invalid`, reason
  `too-many-groups`, past 1000 groups (5000 for `ctx.read` in a module): narrow `where` or group by fewer
  attributes. There is no order, offset or limit: sort the result yourself.
- `key` holds the grouped values as a row would, `null` being a group of its
  own. `count` is exact, without the cap of a count. `sum` comes only when
  asked for, as decimal strings, and `null` when the group has no value. With
  a non-empty `groupBy` an empty selection gives no groups.
- Groups cover every row the user may see in all their tenants: for one
  tenant name the scope attribute in `where`, for a total per tenant name it
  in `groupBy`.
- Sums over `movements` add the columns as they are: they ignore the sign of
  the movement kind and `active`. For balances and turnovers use a virtual
  table as the `source`.

- `where` is a tree: `{ "and": [...] }`, `{ "or": [...] }`, `{ "not": ... }`
  and conditions `{ "attribute", "op", "value" }`. Operators: `eq`, `ne`,
  `lt`, `lte`, `gt`, `gte`, `in` (up to 200 values), `isNull` (no value),
  `contains` and `startsWith` (strings, case-insensitive). `eq` or `ne` with
  `null` is refused (reason `use-isNull`): use `isNull`.
- The type decides which operators apply and whether a field sorts:
  - `String`, `Text`: every operator; sortable.
  - `Integer`, `SmallInt`, `BigInt`, `Numeric`, `Boolean`, `Date`,
    `DateTime`, the key and the line number: `eq`, `ne`, `in`, `lt`, `lte`,
    `gt`, `gte`, `isNull`; sortable.
  - An enumeration: equality and order, by the order of its values in the
    metadata: `lt` is "declared earlier".
  - `Ref` (polymorphic too), `UUID`, the version and `parent`: `eq`, `ne`,
    `in`, `isNull`; not sortable.
  - `Bytes`, `Json`, `RichText`, `Raw` and arrays: `isNull` only; not
    sortable.
- A refused operator or `orderBy` field is `command.invalid` with `path` and a
  `reason`:
  - `only-isNull`: the field takes `isNull` only.
  - `equality-only`: the type has no order; compare with `eq`, `ne`, `in`. To
    sort by a reference, sort by its presentation attribute if it has one.
  - `text-only`: `contains` and `startsWith` apply to `String` and `Text`; use
    equality or order.
- An attribute is a logical name, the key name or the version name. A
  polymorphic reference takes `{ "type": "<Kind>.<Name>", "id" }`.
- `orderBy` takes up to 4 attributes; the key goes only last, and without it
  the server adds the key ascending. `limit` is 1 to 200, for a page of a
  register 1 to 2000; `offset` is up to 10000, past it page by a key condition
  (`{ "attribute": "<key>", "op": "gt", "value": <last key> }`). That
  condition holds only for a page sorted by the key alone. With `orderBy` on an attribute, the condition covers the
  whole sort tuple plus the key, from the last row of the previous page. For
  `orderBy: [{ "attribute": "code", "direction": "asc" }]`:
  `{ "or": [{ "attribute": "code", "op": "gt", "value": <last code> },
{ "and": [{ "attribute": "code", "op": "eq", "value": <last code> },
{ "attribute": "<key>", "op": "gt", "value": <last key> }] }] }`.
- A page leaves out lazy attributes (`load: "lazy"`, `Bytes` by default);
  a card returns them. Filter or sort by a lazy attribute is refused (reason
  `lazy`).
- `include` names up to 16 single-target `Ref` attributes. The rows they
  reference, as the user may see them, come in `included` under
  `"<Kind>.<Name>"` of the target; an invisible target is just missing. A
  page cannot include a lazy `Ref` (reason `lazy`).
- `tabularSections` (`true` or a list of names) puts the lines of a card
  under `tabularSections.<name>`, ordered by line number. The lines of an
  owner come with `ownerVersion`, read by the same statement; an invisible
  owner gives `{ "rows": [] }` without it. A section over 5000 lines is
  refused (reason `tabular-too-large`, `path` — the section), never cut.
- A page of lines filters by the owner (`parent`), the line number and the
  section attributes, ordered by line number by default. With a top-level
  `parent eq <id>` it also returns `ownerVersion`, and its count is not
  capped.

Read a card with its lines and the rows its references point to:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Document", "name": "Invoice" },
    "id": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e",
    "tabularSections": true,
    "include": ["customer", "currency"]
  }
}
```

Read a page of rows:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Catalog", "name": "Currency" },
    "where": { "attribute": "symbol", "op": "eq", "value": "$" },
    "orderBy": [{ "attribute": "description", "direction": "asc" }],
    "offset": 50,
    "limit": 50
  }
}
```

Read fields through references for rows whose keys you have. `cells[i]` belongs
to `rows[i]`, and a field that is itself a reference comes as
`{ id, name, date?, type? }`:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Document", "name": "Invoice" },
    "keys": ["0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e"],
    "values": ["customer.country", "customer.owner.code"]
  }
}
```

Count rows:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Document", "name": "Invoice" },
    "where": { "attribute": "customer", "op": "isNull" },
    "count": true
  }
}
```

Count and sum the rows of each group:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Document", "name": "Invoice" },
    "groupBy": [{ "attribute": "customer" }],
    "sum": ["total"]
  }
}
```

Read the lines of one owner with the owner version:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Document", "name": "Invoice" },
    "tabularSection": "lines",
    "owner": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e"
  }
}
```

Read the lines of all owners that name one item:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Document", "name": "Invoice" },
    "tabularSection": "lines",
    "where": {
      "attribute": "item",
      "op": "eq",
      "value": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e"
    },
    "limit": 50
  }
}
```

Count such lines:

```json simetra:data-read
{
  "query": {
    "object": { "kind": "Document", "name": "Invoice" },
    "tabularSection": "lines",
    "where": {
      "attribute": "item",
      "op": "eq",
      "value": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e"
    },
    "count": true
  }
}
```

Read the records of an independent information register, here those with an
empty `project`. An empty dimension is a key value of its own, so `isNull` names
it like any other value. A register written by documents gives the same rows as
`"source": "movements"`, each with its document in `recorder`:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "InformationRegister", "name": "Rates" },
    "source": "records",
    "where": { "attribute": "project", "op": "isNull" },
    "limit": 50
  }
}
```

Read the records in force at a moment from a periodic register: `sliceLast`
gives the last record of each key up to and including `at`, or the newest one
without `at`. Name the keys in `where`; another moment is another read:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "InformationRegister", "name": "Rates" },
    "source": { "virtualTable": "sliceLast", "at": "2026-12-31T23:59:59Z" },
    "where": {
      "attribute": "project",
      "op": "in",
      "value": [
        "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e",
        "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b"
      ]
    },
    "limit": 50
  }
}
```

Read the movements of an accumulation register:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "AccumulationRegister", "name": "Stock" },
    "source": "movements",
    "orderBy": [{ "attribute": "period", "direction": "desc" }],
    "limit": 50
  }
}
```

Read the balances at a moment:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "AccumulationRegister", "name": "Stock" },
    "source": { "virtualTable": "balance", "at": "2026-12-31T23:59:59Z" },
    "limit": 200
  }
}
```

Read the balances right after one document. `recorder` needs `at`, the moment
of that document, and `inclusive` needs `recorder`; without them the read is
refused. Without `inclusive: true` its own movements are left out:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "AccumulationRegister", "name": "Stock" },
    "source": {
      "virtualTable": "balance",
      "at": "2026-12-15T10:00:00Z",
      "recorder": {
        "object": { "kind": "Document", "name": "Invoice" },
        "id": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e"
      },
      "inclusive": true
    },
    "limit": 200
  }
}
```

Count the keys that had a balance or a turnover in a period. `from` and `to`
are both required and included; `null` is an open bound:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "AccumulationRegister", "name": "Stock" },
    "source": {
      "virtualTable": "balanceAndTurnovers",
      "from": "2026-12-01T00:00:00Z",
      "to": null
    },
    "count": true
  }
}
```

Sum the turnovers of a period by one dimension:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "AccumulationRegister", "name": "Sales" },
    "source": {
      "virtualTable": "turnovers",
      "from": "2026-12-01T00:00:00Z",
      "to": null
    },
    "groupBy": [{ "attribute": "item" }],
    "sum": ["amount"]
  }
}
```

Turnovers by period: `periodicity` is `day`, `month`, `quarter`, `year` or
`recorder` (anything else is refused with `read.periodicity-unknown`).
`period` is the first day of the period in the project time zone; a period
without movements has no row. `recorder` gives a row per key, day and
document (`recorderMoment` orders documents within a day); a document with movements
on two days has two rows, and `groupBy` the recorder to get one. A turnover
register has one measure per resource, under the resource name; a balance
register has receipt and expense:

```json simetra:data-read
{
  "query": {
    "register": { "kind": "AccumulationRegister", "name": "Sales" },
    "source": {
      "virtualTable": "turnoversByPeriod",
      "from": "2026-01-01T00:00:00Z",
      "to": null,
      "periodicity": "month"
    },
    "orderBy": [{ "attribute": "period", "direction": "asc" }],
    "limit": 200
  }
}
```

Seed rows in one transaction. The input schema of `data-command` lists every
operation and says when `expectedVersion` may be omitted: a new document is
created and posted by one batch, `create` with an `id` of your own, then
`post` of that `id`. A `create` without `id` gets a fresh UUID, and the
CLI text output prints `created <kind> <name> <id>` for every new row. A
`create` of a scoped object without its scope value takes the only scope of
that kind the `--as` user is a member of; with none or several the batch is
refused with `data.scope-unspecified` — pass the scope in `values` then:

```json simetra:data-command
{
  "operations": [
    {
      "action": "create",
      "object": { "kind": "Catalog", "name": "Currency" },
      "values": { "description": "US dollar", "symbol": "$" }
    }
  ]
}
```

A tabular section array in `update` replaces the section. Name every
existing line by its key (`ref`), either in the array or in `deleteIds`;
otherwise the command is refused with `command.invalid`, reason
`tabular-rows-missing`, `path` — the section. Build the array only from a
card read with that section or from the lines of the owner, and pass the
`ownerVersion` you read as `expectedVersion`. A line in both the array and
`deleteIds` is refused; an id in `deleteIds` that is already gone is
ignored. Keep one line and delete another:

```json simetra:data-command
{
  "operations": [
    {
      "action": "update",
      "object": { "kind": "Document", "name": "Invoice" },
      "id": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e",
      "expectedVersion": 3,
      "tabularSections": {
        "lines": [
          { "ref": "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b", "quantity": 2 }
        ]
      },
      "deleteIds": { "lines": ["7a2b3c4d-5e6f-4a70-8b8c-9d0e1f2a3b4c"] }
    }
  ]
}
```

Records of an independent information register are written by the operation
`write` (its modes and refusals: the reference on writing records that
`SKILL.md` names). They have no `id` and no version, so state in `expected` what
you read. To change values, read the records by the attributes of `filter`, then
send `merge` with the records whose keys you change in `expected`. A read
compares the period exactly and the stored value is the start of the period in
the time zone of the project, so read it by a range (`gte`, `lt`) and take it
from the row you read:

```json simetra:data-command
{
  "operations": [
    {
      "action": "write",
      "object": { "kind": "InformationRegister", "name": "Rates" },
      "mode": "merge",
      "filter": { "period": "2026-12-01T00:00:00Z" },
      "records": [
        { "project": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e", "rate": "42.50" }
      ],
      "expected": [
        { "project": "0b9d4c5e-8f1a-4c3b-9e2d-6a7f8b9c0d1e", "rate": "41.00" }
      ]
    }
  ]
}
```

- `replace` deletes every record under `filter` that `records` does not name.
  Before it read the whole set under `filter`: an incomplete `expected` is
  `command.conflict` every time. When a page of `data-read` has `limit` rows,
  read on with `offset`. The `read` tool of a running application also cuts a
  large page: while it has `truncated`, go on from `continuation.offset`.
- To change a key (a dimension or the period), send one batch: `replace` of the
  old key with empty `records` and the old record in `expected`, then `merge` of
  the new key with `expected: []`.
  In a running application this batch goes to its `remove` tool, not `write`.

A set of lines over the tabular section limit (5000 lines), or one that is
edited in parts, does not belong in a tabular section: model it as a
separate object or a register.

Limits of one `data-command`, checked before the database is touched; each
refusal is `command.invalid` with the `reason` below:

- up to 500 operations (`batch-too-large`); split a larger seed into
  several calls, each its own transaction;
- up to 5000 lines in one tabular section of an operation
  (`tabular-too-large`, `path` — the section);
- a value within its attribute's `maxBytes` (`too-large`, `path` — the
  attribute).

The tools work only on a development database. Before connecting they check
that the host is this machine (`localhost`, `127.0.0.0/8`, `::1` or a unix
socket); after connecting, that the database itself carries
`simetra.environment = 'development'` (a session setting such as
`options=-c …` does not count). Only a superuser sets it, once per database:

```sql
ALTER DATABASE <database> SET simetra.environment = 'development';
```

Never set it on a shared or hosted database: agent access to other databases
comes in a later version.

These checks are accident guards, not a security boundary. They stop a
launch against the wrong database; they do not stop an agent: an agent with
a shell can call the CLI itself, flags included. The boundary is the
`simetra_runtime` credentials: whoever holds them can act as any user. Keep
them only in the environment of the development database.
