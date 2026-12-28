# Object modules: TypeScript hooks of a command

How the server code of an application adds behaviour to the generated
commands of an object; the router is `SKILL.md`. The typed contract is
`ObjectModule`, `HookContext`, `BeforeWriteContext` and `PostingContext`, exported by
`simetra/model`.

Contents: shape; `beforeWrite` only reads; the context; filling a form (`filling`); a document created from
another (`basedOn`); the price on the date of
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
  `id` or `mark`; the runtime checks the returned draft again. It reads, changes the draft
  or refuses, and writes nothing: see «`beforeWrite` only reads».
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

## `beforeWrite` only reads

**The right is judged first.** The database checks the right before `beforeWrite` runs, so a
person without it never starts your code. A stored row is already locked: `ctx.read` gives it
as the last command left it, and no other command changes it until this one ends. The hook of
a new record runs only for a person who may create in its scope. After the hook the
database judges the result again.

- **`create` must carry the scope.** An object that belongs to a scope is refused without the
  scope attribute, or with `null` in it: `command.invalid`, `path` is the attribute. This
  holds with and without a hook: `beforeWrite` cannot add a missing scope. The root of a scope is
  the scope itself and needs none.
- **A hook does not change how conflicts are found.** With `expectedValues` the database
  compares the fields the operation changes, without them the row version. Two people who
  change different fields both succeed, and the second `beforeWrite` sees what the first one
  saved.
- The type of its context is `BeforeWriteContext`: `HookContext` without `run` and
  `afterCommit`. At run time they fail the command with `command.internal` (code
  `before-write-reads` in the cause of `runtime.hook-error`). While a `beforeWrite` runs, the
  `ctx` of an outer hook does not write either. Give a helper that both hooks call a
  narrow type: `Pick<HookContext, "read">`.

Where to move a write:

| `beforeWrite` wrote | Now |
| --- | --- |
| another object: a log row, a total, a linked record | `ctx.run` in `onWrite`, in the same transaction |
| an object this row must refer to | the caller sends a batch: its first operation creates the target, the next one names its `id` |
| a mail or a call after the commit | `ctx.afterCommit` in `onWrite` |

```ts
export const client = defineObjectModule<Catalogs.Client>({
  async onWrite({ ctx }) {
    await ctx.run({
      action: "create",
      object: { kind: "Catalog", name: "ClientLog" },
      id: crypto.randomUUID(),
      // Add the scope here when the log belongs to one
      values: { client: ctx.id, action: ctx.action },
    })
  },
})
```

Keep the hook short: it holds the lock of the row, and other commands on that row wait. When
the operation names the parent of a hierarchical catalog, or marks a row for deletion, moves
of rows in every scope wait too.

## The context

- `ctx.action` is the operation (`create`, `update`, `markDeletion`,
  `publish`, `unpublish`), `ctx.isNew` is `create`; `ctx.user` is the current
  user.
- `ctx.additionalProperties` is shared by the hooks of one phase only.
- `ctx.run(operation)` runs a phase of another object in the same
  transaction (not in `beforeWrite`), with its own rights check and hooks, and returns the written
  row in the same shape as `onWrite` sees it; when a tabular section the
  operation named is absent from the row of an `update` that posted the
  document again, a hook changed the row after the save: read the row again,
  never send a full array built from the old lines. A `write` of an independent
  information register runs no hooks and returns `null`; write a set with one
  operation, not with one `ctx.run` per record. `ctx.read(query)` reads in
  that transaction. It takes the query of `data-read` and returns `{ rows }`,
  `{ count, capped? }` or `{ groups }`, e.g.
  `ctx.read({ object, where: { attribute: "code", op: "eq", value }, limit: 1 })`.
- The `ctx.run` calls of one hook run one after another, also when you start them together:
  `Promise.all` saves no time. The first one that fails ends the command.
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
import { idOf, pricesOf } from "./prices-of.ts" // reads prices at a moment, below

const amountOf = (quantity: unknown, price: string | null) =>
  price === null || quantity == null
    ? null
    : (multiplyDecimals(String(quantity), price, 2) ?? null)

export const goodsIssue = defineObjectModule<Documents.GoodsIssue>({
  async filling({ ctx, cause, draft }) {
    const lines = draft.tabularSections?.lines ?? []
    if (cause.type === "new" || lines.length === 0) return {}
    const { changed } = cause
    const products = lines.map(({ product }) => product)
    const now = await pricesOf(ctx, products, draft.values?.date)
    const dated = changed.find(
      (one) => one.section === undefined && one.attribute === "date"
    )
    const before =
      dated?.previous === undefined
        ? new Map<string, string>()
        : await pricesOf(ctx, products, dated.previous)
    const filled = lines.map(({ ref, product, quantity, price }) => {
      const placeOf = (attribute: string) =>
        changed.findIndex(
          (one) =>
            one.section !== undefined &&
            one.rowId === ref &&
            one.attribute === attribute
        )
      const chosen = placeOf("product")
      // `changed` is in order: a price typed after the product is the person's
      const another =
        chosen !== -1 &&
        idOf(changed[chosen]!.previous) !== idOf(product) &&
        placeOf("price") < chosen
      const old = before.get(idOf(product))
      // The price of the old date follows the date, an agreed one stays
      const own =
        dated !== undefined &&
        (price == null ? old === undefined : Number(price) === Number(old))
      const next =
        another || own
          ? (now.get(idOf(product)) ?? null)
          : price == null
            ? null
            : String(price)
      return { ref, price: next, amount: amountOf(quantity, next) }
    })
    return {
      values: {
        amount: sumDecimals(filled.flatMap(({ amount }) => amount ?? [])) ?? null,
      },
      tabularSections: { lines: filled },
    }
  },
})
```

- The rule of the price in the example: another product takes its own price, also over a
  price typed before the choice; a new date changes only a price equal to the price of the
  old date.
- `cause` is `{ type: "new" }` or `{ type: "change", changed }`. `changed` lists
  every value changed since the last answer, in the order of the last change, with the key of
  the line (`rowId`).
- `previous` of a change is what stood there at the last answer. It is a hint of the form,
  not a fact of the database: judge no right, refusal or write by it, and work
  without it. Absent means unknown or a new line: then a new date
  leaves a price that is not empty. If the price in the source changed since, the hook takes its own old price for a
  typed one and leaves it.
- `draft` is the whole record: for `new` the defaults under what the caller
  gave, for `change` the values of the form over the stored row. An erased value
  is `null`, also on a required attribute. `date` may be a day, a moment or absent.
- Return only what changes. An absent key leaves the value, `null` erases it.
  `undefined` is refused (`command.internal`, `filling-result`): it would silently keep the
  price of the previous product. `Map.get` and `?.` need `?? null`. A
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
- `source` is the row the new record is created from, `undefined` for a plain new record;
  see «A document created from another».
- `ctx` has only `object`, `user`, `act`, `read`, `at` and `diagnose`. The call
  runs in a transaction that reads one snapshot and always rolls back; a write or
  a call of the runtime from the hook refuses. The right is checked before the hook: `create`
  for a new record, `update` for a stored one, `read` of the source.
- Keep it short: the call has its own budget (`trialBudgetMs`, 5 s), and one user runs
  at most `maxConcurrentTrials` (4) of them at once; the next one gets `command.busy`.
- A folder of a catalog is never filled.

## A document created from another: `basedOn`

Name the sources in the `.meta.json` of the document to create, beside its `filling`:

```json
"basedOn": [{ "kind": "Document", "name": "GoodsIssue" }],
"events": [{ "event": "filling" }]
```

The card of a goods issue then offers «Create: Payment» in its menu, the palette too, and the
new form opens filled. There is no code of the screen to write: the item needs the route of a
new record (`entityNewRoute`) and the right `create`.

```ts
export const payment = defineObjectModule<Documents.Payment>({
  async filling({ ctx, cause, source }) {
    if (cause.type !== "new" || source === undefined) return {}
    const { rows } = await ctx.read({ object: source.object, id: source.id })
    const { client, contract, amount } = rows[0] as Partial<Documents.GoodsIssue>
    return {
      values: {
        client: client ?? null,
        contract: contract ?? null,
        amount: amount ?? null,
      },
    }
  },
})
```

- A source is a catalog or a document (`based-on.source-kind`), each once
  (`based-on.duplicate`), and `filling` must be declared (`based-on.filling-missing`). With
  several sources branch on `source.object.name`.
- The right `read` of the source is checked before the hook, and the read inside it has the
  rights of the user. A `source` that `basedOn` does not name is `command.invalid`.
- Do not carry the `date` of the source over: the new document has its own.
- The new record is filled from the saved source; with unsaved edits the item is disabled.
- Nothing links the two records and a second payment of one issue is allowed. When you need
  the link, add a reference attribute and fill it from `source.id`; refuse what must not
  repeat in `beforeWrite`.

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
// prices-of.ts
import type { HookContext } from "simetra/model"

const BATCH = 200 // the most values one `in` takes

/** Keys compare without letter case: a caller may send them in capitals. */
export const idOf = (value: unknown) => String(value).toLowerCase()

/** The prices of the products at the date, by product; no price, no entry. */
export async function pricesOf(
  ctx: Pick<HookContext, "read" | "at">,
  products: readonly unknown[],
  date: unknown
): Promise<Map<string, string>> {
  const prices = new Map<string, string>()
  const at = ctx.at(date as string | null | undefined)
  const ids = [...new Set(products.flatMap((id) => (id == null ? [] : [idOf(id)])))]
  for (let from = 0; from < ids.length; from += BATCH) {
    const { rows } = await ctx.read({
      register: { kind: "InformationRegister", name: "Prices" },
      source: { virtualTable: "sliceLast", at },
      where: { attribute: "product", op: "in", value: ids.slice(from, from + BATCH) },
      limit: BATCH,
    })
    for (const { product, price } of rows)
      if (price != null) prices.set(idOf(product), String(price))
  }
  return prices
}
```

Never read a price in a loop over the lines: a section holds thousands of them, and the call
has a time budget. With one more dimension (a price type) fix it in `where`, so that a
product has one row.

In `beforeWrite` set a price only when the operation names none **and** the line is new or
its product is another one. A cell left out of an `update` keeps its stored value: a hook
that prices every line without `price` would wipe an agreed price when only the quantity
changes. The date may be absent on an `update` too, and `ctx.at()` would then give today's
price to an old document: take the stored date.

```ts
import type { BeforeWriteContext, Draft } from "simetra/model"
import type { Documents } from "./generated/entities"
import { idOf, pricesOf } from "./prices-of.ts"

type Line = Partial<Documents.GoodsIssue["tabularSections"]["lines"][number]>

async function pricedDraft(
  ctx: BeforeWriteContext,
  draft: Draft<Documents.GoodsIssue>
): Promise<Draft<Documents.GoodsIssue>> {
  const lines: readonly Line[] | undefined = draft.tabularSections?.lines
  if (lines === undefined || lines.every((line) => "price" in line)) return draft
  const stored = ctx.isNew
    ? undefined
    : (await ctx.read({ object: ctx.object, id: ctx.id, tabularSections: ["lines"] }))
        .rows[0]
  const sections = stored?.tabularSections as { lines: Line[] } | undefined
  const kept = new Map(
    sections?.lines.map((line) => [idOf(line.ref), idOf(line.product)])
  )
  const asks = (line: Line) =>
    !("price" in line) &&
    (!kept.has(idOf(line.ref)) ||
      ("product" in line && idOf(line.product) !== kept.get(idOf(line.ref))))
  const prices = await pricesOf(
    ctx,
    lines.filter(asks).map(({ product }) => product),
    draft.values?.date ?? stored?.date
  )
  const priced = lines.map((line) =>
    asks(line) ? { ...line, price: prices.get(idOf(line.product)) ?? null } : line
  )
  // Count the amounts here as well, from the sent cells over the stored ones
  return {
    ...draft,
    tabularSections: { ...draft.tabularSections, lines: priced },
  } as Draft<Documents.GoodsIssue>
}
```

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
such work into `ctx.afterCommit(fn)` of `onWrite`, `posting` or `undoPosting`: it runs after `COMMIT`, at most once,
and only for non-critical work (a crash after `COMMIT` loses it); its error
does not undo the command. On a serverless host, pass `defer` (`waitUntil`) to
`createCommandRuntime`, or `run` waits for this work before it returns.

A hook gets no database client and no SQL text. A row rule that must hold for
every writer belongs in the database (`EventSubscription`, row rules, rights),
not in a hook.
