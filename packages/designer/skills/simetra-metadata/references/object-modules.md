# Object modules: TypeScript hooks of a command

How the server code of an application adds behaviour to the generated
commands of an object; the router is `SKILL.md`. The typed contract is
`ObjectModule`, `HookContext` and `PostingContext`, exported by
`simetra/model`.

Contents: shape; the context; posting documents; no external I/O in a hook.

## Shape

An object module is a plain object typed by the generated entity type
(`entities.d.ts` from `compile --out`) and keyed by 1C write events:

```ts
import { defineObjectModule } from "simetra/model"
import type { Catalogs } from "./generated/entities" // the compile --out file

export const client = defineObjectModule<Catalogs.Client>({
  beforeWrite({ ctx, draft }) {
    return draft
  },
  onWrite({ ctx, row }) {},
})
```

- `beforeWrite` (1C `ПередЗаписью`) runs before the core function and returns
  the draft `{ values?, tabularSections? }` the phase writes. It never adds
  `id` or `mark`; the runtime checks the returned draft again.
- The draft of a document holds the date the command gave, not the moment of the
  row: `draft.values.date` is absent when the caller omitted it, a day
  `YYYY-MM-DD` when the caller gave no time, or a moment with an offset. The
  database chooses the time later, on the write: a missing date of a new document
  is now, a day is after the last document of that day. The hook may set `date`
  to a moment or to a day, or remove it (on `update` the stored date then stays);
  `null` and a day that does not exist are `command.invalid`. Handle all three
  forms when you derive something from the date (`numberPrefix`); read the real
  moment from `row.date` in `onWrite` or `posting`.
- `onWrite` (1C `ПриЗаписи`) sees the written row in the same transaction.
  The row has the shape of a card read: the tabular sections that the phase
  wrote are under `row.tabularSections.<name>`, never at the top level;
  they are those of the draft `beforeWrite` returned, any other is absent. In the phase that creates a
  scope root, a row its author may not read has only the key and the version.
- Both run on the operations `create`, `update`, `markDeletion`, `publish` and
  `unpublish`; `delete` raises no module event. On `markDeletion`, `publish`
  and `unpublish` the draft is empty: a returned draft with values fails with
  `command.invalid`. The mark of `markDeletion` is `ctx.mark`.
- The host passes modules to `createCommandRuntime` (`simetra/server`) as
  `objectModules`, keyed `"<Kind>.<Name>"` (`"Catalog.Client"`). An unknown
  object or hook key fails runtime creation, not the first command.

## The context

- `ctx.action` is the operation (`create`, `update`, `markDeletion`,
  `publish`, `unpublish`), `ctx.isNew` is `create`; `ctx.user` is the current
  user.
- `ctx.additionalProperties` is shared by the hooks of one phase only.
- `ctx.run(operation)` runs a phase of another object in the same
  transaction, with its own rights check and hooks, and returns the written
  row in the same shape as `onWrite` sees it; when a tabular section the
  operation named is absent from the row of an `update` that posted the
  document again, a hook changed the row after the save: read the row again,
  never send a full array built from the old lines. A `write` of an independent
  information register runs no hooks and returns `null`; write a set with one
  operation, not with one `ctx.run` per record. `ctx.read(query)` reads in
  that transaction. It takes the query of `data-read` and returns `{ rows }`,
  `{ count, capped? }` or `{ groups }`, e.g.
  `ctx.read({ object, where: { attribute: "code", op: "eq", value }, limit: 1 })`.
- Groups (`groupBy`, `sum`) follow the rules of `data-read`, its warnings
  about tenants and `movements` too. In a module a sum of integers is a
  `bigint` and a sum of `Numeric` a string; a refusal (`too-many-groups`) ends
  the command like any refused read.
- A tabular section array in an `update` passed to `ctx.run` replaces the
  section: every existing row must be in the array or in `deleteIds`,
  otherwise the command fails with `command.invalid`
  `reason: "tabular-rows-missing"` — the same rule as `data-command`.
  `ctx.run` always checks this. Build the array from a `ctx.read` of the
  owner's lines.
- One command transaction may start at most `BATCH_MAX` phases through
  `ctx.run`, counted together with the subordinate rows a deletion mark spreads
  to (`SKILL.md`, "Folders and the deletion mark on subordinate rows"); past it
  `ctx.run` fails with `command.depth` `reason: "phases"`. Nesting deeper than the runtime's depth limit is
  `command.depth` too.
- Hook time counts toward the command's time budget: a command past it
  fails with `command.timeout`, and a lock wait past the lock timeout with
  `command.busy`. Keep hooks short.
- `ctx.reject(code, { path?, shortage?, message? })` fails the command with
  `command.rejected`. `message` is the reason in your words, and the form shows it
  at the place `path` names, or above the form without a `path`:

  ```ts
  ctx.reject("price-missing", {
    path: `goods.${index}.price`, // the index counts from 0
    message: { uk: "Вкажіть ціну: без неї товар не продати", en: "Enter a price: goods cannot be sold without one" },
  })
  ```

  - One short sentence, at most 500 characters in each language; one language is
    enough. A longer or a blank one is a hook error (`command.internal`, code
    `reject-message` in the cause of `runtime.hook-error`), it is never cut.
  - Say what to do. Do not name the field or the number of its line: the platform
    says them beside the text.
  - Put into `message` no data that the author of the request may not see, in no
    hook and no phase: the platform does not check it.
  - `code` is a constant, never built from values: it goes to the journal, the
    text does not.
  - A refusal inside a phase of `ctx.run` carries no `path`: it stands above the
    form. In a phase of a subordinate row that a deletion mark spreads to, only
    `code` reaches the caller, as `reason`.

## Posting documents

A document that posts movements adds two events to `beforeWrite` and
`onWrite`: `posting` runs after the core `post` wrote the movements, and
`undoPosting` after the core `unpost` deleted them. Both run in the same
transaction, and a failure rolls back everything, movements included.

- `ctx.action` is `post` or `unpost` in them; the other operations of the
  document keep `create`, `update` and `markDeletion`.
- An `update` of a posted document posts it again itself, in the same
  operation: `beforeWrite`, the save, `onWrite`, then `posting`;
  `undoPosting` does not run. The user needs the rights `update`, `unpost` and
  `post`. Send `update` alone; `[update, post]` also works and posts once. If
  `posting` rejects, nothing is saved. To save without posting, send
  `[unpost, update]`, and to mark the changed document
  `[unpost, update, markDeletion]`: an `unpost` or a mark after the `update` of
  a posted document is `command.invalid` `reason: "reopen-without-post"`.
- Marking a posted document for deletion unposts it first, in the same
  operation: `undoPosting` runs before `beforeWrite` of the mark, and the user
  needs the right `unpost` as well. Removing the mark does not post it again.
- `row` holds the attributes of the document without its tabular sections. Read
  the lines with a card. The rows of `ctx.read` are untyped, so cast the
  sections to the generated type:

  ```ts
  export const sale = defineObjectModule<Documents.Sale>({
    async posting({ ctx }) {
      const { rows } = await ctx.read({
        object: ctx.object,
        id: ctx.id,
        tabularSections: ["goods"],
      })
      const { goods } = rows[0]!.tabularSections as Pick<
        Documents.Sale["tabularSections"],
        "goods"
      >
      for (const line of goods) {
        // line.item, line.qty, …
      }
    },
  })
  ```

  The read runs in the command's transaction under the lock of the document, so
  it sees the lines the same command saved before posting. It applies the rights of the user; to check stock, use `ctx.balances`.
- `ctx.balances(register, { at? })` is available only in `posting` and
  `undoPosting`. `register` is a balance register from the document's
  `registerMovements` (its logical name or a `MetadataRef`), otherwise the
  command fails with `command.invalid`. `at` is `"document"` (default: the
  document's moment, its own movements included), `"current"` or
  `{ date }` (movements up to the moment inclusive; an ISO datetime with `Z` or an
  offset, a date without a time is `command.invalid`). The result holds the rows of the keys this
  document touched, with dimensions and resources by logical names; sums of
  `Integer` resources are `bigint`, `Numeric` ones strings.
- `ctx.reject(code, { path?, shortage?, message? })` with `shortage: { register,
  resource, key }` reports a negative balance in a structured way (`register`
  is a `MetadataRef`, `resource` a logical name, `key` the key columns by
  logical names); the platform puts no balance values into the error.
- `ctx.run` in `posting` must not `update` the document being posted, also not
  through the events of another document: it is refused with `command.invalid`
  `reason: "posting-in-progress"`. Change the row in `beforeWrite`, or write
  the movements by the movement query of the document. An `update` of another
  posted document posts that one again.
- A `ctx` method works only while its hook runs. Never keep `ctx` for later:
  a late call fails the command (`command.internal`).
- A failure the hook catches still fails the command; await every `ctx.run`.

## No external I/O in a hook

A serialization failure or a deadlock reruns the whole transaction, hooks
included. A hook never calls HTTP, mail or a queue outside the database. Put
such work into `ctx.afterCommit(fn)`: it runs after `COMMIT`, at most once,
and only for non-critical work (a crash after `COMMIT` loses it); its error
does not undo the command. On a serverless host, pass `defer` (`waitUntil`) to
`createCommandRuntime`, or `run` waits for this work before it returns.

A hook gets no database client and no SQL text. A row rule that must hold for
every writer belongs in the database (`EventSubscription`, row rules, rights),
not in a hook.
