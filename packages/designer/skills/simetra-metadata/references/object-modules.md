# Object modules: TypeScript hooks of a command

How the server code of an application adds behaviour to the generated
commands of an object; the router is `SKILL.md`. The typed contract is
`ObjectModule`, `HookContext`, `BeforeWriteContext` and `PostingContext`, exported by
`simetra/model`.

Contents: shape; `beforeWrite` only reads; the stored row and the candidate (`beforeWrite`); what is missing (`fillCheck`); the context; filling a form (`filling`); a document created from
another (`basedOn`); the price on the date of
the document (`ctx.at`); posting documents; no external I/O in a hook.

## Shape

An object module is a plain object typed by the generated entity type
(`entities.d.ts` from `compile --out`) and keyed by 1C write events:

```ts
import { defineObjectModule } from "simetra/model"
import type { Catalogs } from "./generated/entities" // the compile --out file

export default defineObjectModule<Catalogs.Client>({
  beforeWrite({ ctx, draft, candidate, stored }) {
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
- Put the module into `<Name>.module.ts` beside the metadata file of the object, as the
  default export. `compile --out` writes `object-modules.server.ts` with the map of all
  modules; the host passes its `objectModules` to `createCommandRuntime`
  (`simetra/server`). Do not write the map by hand. Run the generation after you add,
  move or delete a module file: until then neither the catalog nor the map knows it.
  The map imports `#metadata/….module.ts`: map `"#metadata/*"` in `imports` of
  `package.json` and set `allowImportingTsExtensions` in `tsconfig.json`.
- Keep modules out of the browser: form code never imports a module file. TanStack Start
  denies only `*.server.*`, and only to importers in `src/`, so extend it in `vite.config.ts`:
  `tanstackStart({ importProtection: { include: ["src/**", "metadata/**", "generated/**"], client: { files: ["**/*.server.*", "**/*.module.ts"] } } })`.
- A report has a module too: `defineReportModule` with the functions of its fields that code computes.
- A module file beside an object without hooks (a register, an enumeration) is refused by the
  compiler (`module.object-without-hooks`).
- An object with a module file and no module in the map fails runtime creation
  (`object-modules.module-missing`), a module file without a default export too
  (`object-modules.no-default`). An unknown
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

| `beforeWrite` wrote                                 | Now                                                                                           |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| another object: a log row, a total, a linked record | `ctx.run` in `onWrite`, in the same transaction                                               |
| an object this row must refer to                    | the caller sends a batch: its first operation creates the target, the next one names its `id` |
| a mail or a call after the commit                   | `ctx.afterCommit` in `onWrite`                                                                |

```ts
export default defineObjectModule<Catalogs.Client>({
  async onWrite({ ctx }) {
    await ctx.run({
      action: "create",
      object: { kind: "Catalog", name: "ClientLog" },
      id: crypto.randomUUID(),
      // Add the scope here when the log belongs to one
      values: { description: ctx.action, client: ctx.id },
    })
  },
})
```

Keep the hook short: it holds the lock of the row, and other commands on that row wait. When
the operation names the parent of a hierarchical catalog, or marks a row for deletion, moves
of rows in every scope wait too.

## The stored row and the candidate

An operation names only what changes. `beforeWrite` gets the whole object beside it, so
do not read the object yourself:

|                                        | Header: `values`   | Lines                           |
| -------------------------------------- | ------------------ | ------------------------------- |
| `draft` — what the operation names     | `draft.values`     | `draft.tabularSections?.lines`  |
| `stored` — what stands in the database | `stored?.values`   | `await stored?.rows("lines")`   |
| `candidate` — both together            | `candidate.values` | `await candidate.rows("lines")` |

```ts
export default defineObjectModule<Documents.GoodsIssue>({
  async beforeWrite({ draft, candidate }) {
    if (draft.tabularSections?.lines === undefined) return draft
    // Every line with all its cells, also when the operation names one cell
    const lines = (await candidate.rows("lines")).map((line) => ({
      ...line,
      amount: lineAmount(line.quantity, line.price),
    }))
    const amount = documentAmount(lines.map((line) => line.amount))
    return {
      ...draft,
      values: { ...draft.values, amount },
      tabularSections: { ...draft.tabularSections, lines },
    }
  },
})
```

- Compute from `candidate`, return `draft`. `stored` and `candidate` are copies: a change in
  them writes nothing.
- `stored` is absent for a new record. It is the row under the lock, so nobody changes it
  before your write.
- To see what changed, compare with `stored`. A line with another product and no price still
  has the price of the previous product in `candidate`. Never compare numbers with `!==`: the
  database gives `"10.00"` where the caller sent `"10"`.
- `null` is an empty value. An absent key means that nobody named the attribute and it has no
  constant default: the database may fill it (a number, the current time) or refuse the row.
  A new record and a new line have their constant defaults, a folder has none. The marks the
  system keeps (`deletionMark`, `posted`, `isFolder`) are absent in a new record: test them
  with `=== true`.
- `rows` reads the section once, only when you call it, with the rights of the user. Do not
  call it when the header is enough. The lines come in the order of the draft and may go back
  into it as they are. Call it only while the hook runs; an unknown section is an error of the
  hook (`command.internal`, `candidate-section-unknown`).
- On `markDeletion`, `publish` and `unpublish` `candidate` equals `stored`.
- Ids come in lower case in every hook, as the database prints them: compare them and use them
  as keys of a `Map` directly. An id inside a text attribute stays as it is, and so
  does `ctx.act.sub`: it is the address of an agent, not an id.

## What is missing: `fillCheck`

A save or a posting is refused with everything the object lacks at once:
`command.rejected` with `problems`. The platform adds the empty required attributes by
itself (`fill.required`, and `fill.required-on-post` for `requiredOnPost` of a document to
post); `fillCheck` adds the rules of the application. A `create` answers for every
attribute. An `update` answers in the header only for what it names or what `beforeWrite`
empties: a stored empty value does not stop a change of another attribute. A write that is to
be posted is judged whole for `requiredOnPost`. `description` of a catalog counts
as required while the catalog asks for it (`descriptionRequired`).

```ts
async fillCheck({ candidate, forPosting }) {
  if (!forPosting) return []
  const lines = await candidate.rows("lines")
  return lines.flatMap(({ price }, i) =>
    price != null && Number(price) <= 0
      ? [{ code: "price-not-positive", path: `lines.${i}.price` }]
      : []
  )
},
```

- **When.** On `create`, `update` and `post`, after `beforeWrite` and before the row is stored
  or posted, once the database checked the right. `markDeletion`, `publish`, `unpublish` and
  `delete` do not call it, and neither does `post` of a posted or marked document.
- **`forPosting`** is `true` for a `post` sent alone, for the last `create` or `update` before
  a `post` in the batch, and for the last `update` of a posted document that the server posts
  again. An earlier write of the batch gets `false`: a later one may complete it. In a batch
  the check runs once, on that write, and not again in `post`.
- It gets `ctx` (`object`, `user`, `act`, `read`, `at`, `diagnose`), `candidate`, `stored`
  (absent for a new row) and `forPosting`. It only reads: no `run`, no `reject`, no
  `ctx.balances`. Any value of `candidate` may be `null` or absent: do not throw on it.
- Return `{ code, path?, message? }[]`, `[]` when nothing is wrong. `path` is an attribute
  (`contract`), a section (`lines`) or a cell `lines.<i>.price`, where `i` is the position
  from zero in `candidate.rows("lines")`; the platform turns it into the number the person
  sees.
- `code` is a constant of 1 to 64 characters of `a-z 0-9 . -`, never built from values, and
  never starts with a prefix of the platform (`value.`, `fill.`, `choice.`, `constraint.`,
  `storage.`). The same holds for `ctx.reject`. `message` follows the rules of `ctx.reject`
  below; at the place of an empty attribute it replaces the word of the platform.
- A wrong answer (no array, an extra key, a bad code, an unknown `path`) fails the command
  with `command.internal`.
- A `post` sent alone holds `FOR UPDATE` of the document while the check runs: nobody can
  create a record that refers to it until then. Make no external call.

| The rule                                                                             | Put it in                               |
| ------------------------------------------------------------------------------------ | --------------------------------------- |
| a value that can be computed (a total, a price)                                      | `beforeWrite`: it counts                |
| the object must not be saved or posted like this                                     | `fillCheck`: it judges                  |
| stock and other balances; a rule that must hold also after `onWrite` changed the row | `posting`: only there is `ctx.balances` |

A `requiredOnPost` attribute that only `onWrite` fills is empty for the check of a write that
is to be posted: the check sees the candidate before `onWrite`, and so does `fillCheck` with
`forPosting`. Set a
value that can be computed in `beforeWrite`; for a reference to a new object see «Where to
move a write».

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
- In a hook one `in` takes up to `TABULAR_LINES_MAX` (5000) values, 200 for a polymorphic
  reference, and `limit` goes up to the same 5000 rows. Pass a `limit` as large as the list,
  or rows are lost. A longer list ends the command (`command.invalid`), and the journal names
  the limit (`hook-read-limit`). A request over the network keeps its own smaller limits.
- The `ctx.run` calls of one hook run one after another, also when you start them together:
  `Promise.all` saves no time. The first one that fails ends the command.
- Groups (`groupBy`, `sum`) follow the rules of `data-read`, its warnings
  about tenants and `movements` too. In a module a sum of integers is a
  `bigint` and a sum of `Numeric` a string; a hook gets up to
  5000 groups, and more (`too-many-groups`) end the command like any refused read.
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
  `command.rejected` and this one reason in `problems`. `message` is the reason in your words, and the form shows it
  at the place `path` names, or above the form without a `path`:

  ```ts
  ctx.reject("price-missing", {
    path: `goods.${index}.price`, // the index counts from 0
    message: {
      uk: "Вкажіть ціну: без неї товар не продати",
      en: "Enter a price: goods cannot be sold without one",
    },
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
    text does not. It follows the rule of `fillCheck` above; another code is a hook
    error (`command.internal`, code `reject-code`).
  - The number of a line in `path` goes to the person as you wrote it: unlike
    `fillCheck`, the platform does not translate it.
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
     { "event": "filling", "whenChanged": ["lines.product"] }
   ]
   ```

   `whenChanged` takes header attributes, also a written standard one such as `date`,
   and `<section>.<attribute>`; leave it out to fill only a new record. It is not
   allowed with `saveMode: "autosave"` (`events.when-changed-autosave`): count
   the value in `beforeWrite` there.

2. Put the function into `<Name>.module.ts` beside the metadata file. Without the file the
   compiler refuses (`events.module-missing`).
3. Regenerate the catalogs: the generated map takes the module.

```ts
import { defineObjectModule } from "simetra/model"
import type { Documents } from "./generated/entities"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts" // form-code.md
import { pricesOf } from "./prices-of.ts" // reads prices at a moment, below

export default defineObjectModule<Documents.GoodsIssue>({
  async filling({ ctx, cause, draft }) {
    if (cause.type === "new") return {}
    const chosen = new Set(
      cause.changed.flatMap(({ attribute, rowId }) =>
        attribute === "product" ? rowId : []
      )
    )
    const lines = draft.tabularSections?.lines ?? []
    const isChosen = (line: (typeof lines)[number]) => chosen.has(line.ref!)
    const prices = await pricesOf(
      ctx,
      lines.filter(isChosen).map(({ product }) => product),
      draft.values?.date
    )
    const filled = lines.map((line) => {
      if (!isChosen(line)) return line
      const price = prices.get(line.product) ?? null
      return { ...line, price, amount: lineAmount(line.quantity, price) }
    })
    return {
      values: {
        amount: documentAmount(filled.map(({ amount }) => amount ?? null)),
      },
      tabularSections: { lines: filled },
    }
  },
})
```

- The example prices only the lines whose product was chosen. Another date leaves the prices
  as they are: whether it should price them again is a decision of the application.
- `cause` is `{ type: "new" }` or `{ type: "change", changed }`. `changed` lists
  every value changed since the last answer, in the order of the last change, with the key of
  the line (`rowId`).
- `previous` of a change is what stood there at the last answer. It is a hint of the form,
  not a fact of the database: judge no right, refusal or write by it, and work
  without it. Absent means unknown or a new line.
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
  (`<Name>.form.ts`) does not run after the answer. What the person entered later than
  the change that asked is kept by the form; do not compare times in the hook. Keep the formula in one file for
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
export default defineObjectModule<Documents.Payment>({
  async filling({ ctx, cause, source }) {
    if (cause.type !== "new" || source === undefined) return {}
    const { rows } = await ctx.read({ object: source.object, id: source.id })
    const { client, contract, amount } =
      rows[0] as Partial<Documents.GoodsIssue>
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

| `value`           | The moment                                                    |
| ----------------- | ------------------------------------------------------------- |
| a full moment     | the same                                                      |
| today, or nothing | now, one value for the whole attempt, from the database clock |
| another day       | the last instant of that day in the project time zone         |

A value that is no date is an error of the hook (`command.internal`).

```ts
// prices-of.ts
import type { HookContext } from "simetra/model"

/** The prices of the products at the date, by product; no price, no entry. */
export async function pricesOf(
  ctx: Pick<HookContext, "read" | "at">,
  products: readonly (string | null | undefined)[],
  date: string | null | undefined
): Promise<Map<unknown, string>> {
  const value = products.flatMap((id) => id ?? [])
  if (value.length === 0) return new Map()
  const { rows } = await ctx.read({
    register: { kind: "InformationRegister", name: "Prices" },
    source: { virtualTable: "sliceLast", at: ctx.at(date) },
    where: { attribute: "product", op: "in", value },
    limit: value.length,
  })
  return new Map(rows.map(({ product, price }) => [product, price as string]))
}
```

Never read a price in a loop over the lines: a section holds thousands of them, and the call
has a time budget. With one more dimension (a price type) fix it in `where`, so that a
product has one row.

In `beforeWrite` set a price only when the operation names none **and** the line is new or
its product is another one: a hook that prices every line without `price` would wipe an
agreed price when only the quantity changes. Take the date from `candidate`: an `update` may
leave it out, and `ctx.at()` would then give today's price to an old document.

```ts
import { defineObjectModule } from "simetra/model"
import type { Documents } from "./generated/entities"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts" // form-code.md
import { pricesOf } from "./prices-of.ts"

export default defineObjectModule<Documents.GoodsIssue>({
  async beforeWrite({ ctx, draft, candidate, stored }) {
    const sent = draft.tabularSections?.lines
    if (sent === undefined) return draft
    const before = new Map(
      (await stored?.rows("lines"))?.map(({ ref, product }) => [ref, product])
    )
    const all = await candidate.rows("lines")
    const asked = new Set(
      all.filter(
        ({ ref, product }, i) =>
          !Object.hasOwn(sent[i]!, "price") && product !== before.get(ref)
      )
    )
    const prices = await pricesOf(
      ctx,
      [...asked].map(({ product }) => product),
      candidate.values.date
    )
    const lines = all.map((line) => {
      const priced = asked.has(line)
        ? { ...line, price: prices.get(line.product) ?? null }
        : line
      return { ...priced, amount: lineAmount(priced.quantity, priced.price) }
    })
    const amount = documentAmount(lines.map((line) => line.amount))
    return {
      ...draft,
      values: { ...draft.values, amount },
      tabularSections: { ...draft.tabularSections, lines },
    }
  },
})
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
  export default defineObjectModule<Documents.Sale>({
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
