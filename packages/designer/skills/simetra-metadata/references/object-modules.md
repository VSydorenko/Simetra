# Object modules: TypeScript hooks of a command

How the server code of an application adds behaviour to the generated
commands of an object; the router is `SKILL.md`. The typed contract is
`ObjectModule`, `HookContext` and `PostingContext`, exported by
`simetra/model`.

Contents: shape; the context; filling a form (`filling`); the price on the date of
the document (`ctx.at`); posting documents; no external I/O in a hook.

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
  object or hook key fails runtime creation, not the first command. So does a
  `filling` declared without a function (`object-modules.filling-missing`) or a
  function without the declaration (`object-modules.filling-undeclared`). A tool that has no
  application code passes `objectModules: "none"`: it reads and writes as
  before, and only `fill` of an object with `filling` refuses
  (`command.invalid`, `reason: "filling-without-modules"`).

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

## Filling a form: `filling`

`filling` computes on the server what the form cannot: a price, the terms of a
contract. A client reaches it through `writerOf(runtime).fill` (`simetra/data`), server code
through `runtime.fill(session, input)`: once for a new record and again after a
person changes an attribute you name. It writes nothing.

1. Declare the event in the object's `.meta.json`:

   ```json
   "events": [
     { "event": "filling", "whenChanged": ["date", "lines.product"] }
   ]
   ```

   `whenChanged` takes header attributes, also a written standard one such as `date`,
   and `<section>.<attribute>`; leave it out to fill only a new record. It is not
   allowed with `saveMode: "autosave"` (`events.when-changed-autosave`): count
   the value in `beforeWrite` there.
2. Put the function into `<Name>.module.ts` beside the metadata file. Without the file the
   compiler refuses (`events.module-missing`).
3. Regenerate the catalogs and pass the module in `objectModules`.

```ts
import { defineObjectModule, multiplyDecimals, sumDecimals } from "simetra/model"
import type { Documents } from "./generated/entities"
import { priceOf } from "./price-of.ts" // reads the price at a moment, below

const amountOf = (quantity: unknown, price: string | null) =>
  price === null || quantity == null
    ? null
    : (multiplyDecimals(String(quantity), price, 2) ?? null)

export const goodsIssue = defineObjectModule<Documents.GoodsIssue>({
  async filling({ ctx, cause, draft }) {
    const lines = draft.tabularSections?.lines ?? []
    if (cause.type === "new" || lines.length === 0) return {}
    const changeOf = (attribute: string, rowId?: string) =>
      cause.changed.find(
        (one) =>
          one.attribute === attribute &&
          (one.section === undefined || one.rowId === rowId)
      )
    const { date } = draft.values ?? {}
    const filled = []
    for (const { ref, product, quantity, price } of lines) {
      const was = { product: changeOf("product", ref!), date: changeOf("date") }
      // A change without `previous` says nothing about the old price
      const unknown = [was.product, was.date].some(
        (change) => change !== undefined && change.previous === undefined
      )
      const given = unknown
        ? null
        : await priceOf(
            ctx,
            was.product === undefined ? product : was.product.previous,
            was.date === undefined ? date : was.date.previous
          )
      // The price this hook gave itself follows the change, a typed one stays.
      const own = price == null || (given !== null && Number(price) === Number(given))
      const next = own ? await priceOf(ctx, product, date) : String(price)
      filled.push({ ref, price: next, amount: amountOf(quantity, next) })
    }
    return {
      values: {
        amount: sumDecimals(filled.flatMap(({ amount }) => amount ?? [])) ?? null,
      },
      tabularSections: { lines: filled },
    }
  },
})
```

- `cause` is `{ type: "new" }` or `{ type: "change", changed }`. `changed` lists
  every value changed since the last answer, in the order of the last change, with the key of
  the line (`rowId`).
- `previous` of a change is what stood there at the last answer. It is a hint of the form,
  not a fact of the database: judge no right, refusal or write by it, and work
  without it. Absent means unknown or a new line: then keep a price that is not
  empty. If the price in the source changed since, the hook takes its own old price for a
  typed one and leaves it.
- In the example an empty price counts as not given: a price the person erased comes
  back with the next answer. To keep it empty, fill only the lines named in `changed`.
- `draft` is the whole record: for `new` the defaults under what the caller
  gave, for `change` the values of the form over the stored row. An erased value
  is `null`, also on a required attribute. `date` may be a day, a moment or absent.
- Return only what changes. An absent key leaves the value, `null` erases it. A
  returned section is its whole array: a line you leave out is removed, a line
  may leave out cells and keep its `ref`; a line without `ref` is new and the
  server gives it a key. The scope attribute, `numberPrefix`, a key of another
  row or a value the write would refuse is an error of the hook
  (`command.internal`, `runtime.hook-error` with `filling-result`).
- Return a consistent result: the price together with the amounts computed from it. Form code
  (`<Name>.form.ts`) does not run after the answer. Keep the formula in one file for
  the form, `filling` and `beforeWrite`.
- No price on that date: decide it in the hook. `null` clears the old price, an
  absent key leaves it.
- The save does not call `filling`. A value that must be right in the database is counted
  in `beforeWrite` too: an import or your own server code may never ask for `fill`.
- `source` is the row the new record is filled from. Read it with `ctx.read`.
  Do not copy its `date`: the new document has its own.
- `ctx` has only `object`, `user`, `act`, `read`, `at` and `diagnose`. The call
  runs in a transaction that reads one snapshot and always rolls back; a write or
  a call of the runtime from the hook refuses. The right is checked before the hook: `create`
  for a new record, `update` for a stored one, `read` of the source.
- Keep it short: the call has its own budget (`trialBudgetMs`, 5 s), and one user runs
  at most `maxConcurrentTrials` (4) of them at once; the next one gets `command.busy`.
- A folder of a catalog is never filled.

## The price on the date of the document: `ctx.at`

`ctx.at(value)` turns a document date into the moment to read registers at. It is
synchronous and works in `filling` and `beforeWrite`:

| `value` | The moment |
| --- | --- |
| a full moment | the same |
| today, or nothing | now, one value for the whole attempt, from the database clock |
| another day | the last instant of that day in the project time zone |

A value that is no date is an error of the hook (`command.internal`).

```ts
// price-of.ts
import type { HookContext } from "simetra/model"

export async function priceOf(
  ctx: Pick<HookContext, "read" | "at">,
  product: unknown,
  date: unknown
): Promise<string | null> {
  if (product == null) return null
  const { rows } = await ctx.read({
    register: { kind: "InformationRegister", name: "Prices" },
    source: {
      virtualTable: "sliceLast",
      at: ctx.at(date as string | null | undefined),
    },
    where: { attribute: "product", op: "eq", value: product as string },
    limit: 1,
  })
  return (rows[0]?.price as string | undefined) ?? null
}
```

In `beforeWrite` of an `update` the date may be absent, and `ctx.at()` would then give
today's price to an old document. Read the stored date first:

```ts
async function dateOf(ctx: HookContext, draft: { values?: { date?: string } }) {
  if (draft.values?.date !== undefined || ctx.isNew) return draft.values?.date
  const { rows } = await ctx.read({ object: ctx.object, id: ctx.id })
  return rows[0]?.date as string
}
```

- Do not recount the prices on every write: price only a line that names no price. After
  the save the date has a full moment, and a price recounted at it may differ from the one
  the person saw.
- For another day the form asks at the last instant, and the saved document stands earlier in
  that day. When a price changes within the day, the two may differ.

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
