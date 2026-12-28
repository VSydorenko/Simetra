# Form code: dependent values while a person edits

How an application changes one unsaved field after another: an amount after the
quantity and the price, a contract cleared after the client. The router is
`SKILL.md`. The typed contract is `defineObjectForm`, `FormEdit` and
`FormDraft`, exported by `simetra/ui/model`.

Contents:

- [When to use it](#when-to-use-it)
- [Declare and wire it](#declare-and-wire-it)
- [Show it as a value, not as an input](#show-it-as-a-value-not-as-an-input)
- [One formula for the form and the server](#one-formula-for-the-form-and-the-server)
- [The form code](#the-form-code)
- [When it runs and what it may write](#when-it-runs-and-what-it-may-write)
- [Clear a field that no longer fits](#clear-a-field-that-no-longer-fits)
- [A form of your own](#a-form-of-your-own)

## When to use it

- The person must see the dependent value before saving, and the form has all it
  is counted from → form code.
- The value comes from the database (the price of a product on the date of the document) → the `filling`
  event of the object module. It returns the price together with the amount:
  form code does not run after its answer. What the person entered after the change
  that asked stays, and `change` runs for that cell: the amount follows the price they
  typed.
- The value only has to be right in the database → `beforeWrite` alone
  (object modules, `SKILL.md`).
- A column total under the lines of the card → `total: true` on the column, no
  code.

Form code is a convenience of the screen. Agents, imports and other writers do
not run it, so a value that must be right is counted again in `beforeWrite`.

It works on an object with `saveMode: "explicit"` only; the compiler refuses
`autosave` (`form.change-autosave`), where every field is saved on its own.

## Declare and wire it

1. In the object's `.meta.json` set the key, and mark an attribute that only
   the code fills, so that a required one needs no field or column that a person
   can edit:

   ```json
   "presentation": { "changeHandler": true }
   ```

   ```json
   {
     "name": "amount",
     "type": "Numeric",
     "precision": 15,
     "scale": 2,
     "required": true,
     "filledByCode": true
   }
   ```

2. Put `<Name>.form.ts` beside `<Name>.meta.json`, with the form code as its
   default export. A key without the file is `form.module-missing`, a file
   without the key is `form.module-undeclared`.
3. `compile --out <dir>` writes `object-forms.ts`, which imports the files by
   `#metadata/…`. Map it in the application's `package.json` to your metadata
   directory:

   ```json
   "imports": { "#metadata/*": "./metadata/*" }
   ```

   The paths end in `.ts`: set `allowImportingTsExtensions` in `tsconfig.json`.

4. Pass the generated list to the application:

   ```ts
   import type { ClientCatalog } from "simetra/model"
   import { simetraApp } from "simetra/shell"
   import { objectForms } from "../generated/object-forms"

   export const openApp = (clientCatalog: ClientCatalog) =>
     simetraApp(clientCatalog, { forms: objectForms })
   ```

`simetraApp` refuses a list that does not match the catalog
(`ui.object-form-missing`, `ui.object-form-undeclared`): compile again and pass
the forms of the same compile as the catalog. The standard card needs nothing
else.

The browser loads the form code. It, and everything it imports, must not reach
server code.

## Show it as a value, not as an input

A field that the code counts must not look like an input: what a person types
there is overwritten. Set `readOnly` on the `field`, or on the `column` of a
table, in the declared form of the object:

```json
"presentation": {
  "changeHandler": true,
  "form": {
    "elements": [
      { "type": "field", "attribute": "date" },
      { "type": "field", "attribute": "amount", "readOnly": true },
      {
        "type": "table",
        "section": "lines",
        "children": [
          { "type": "column", "attribute": "quantity" },
          { "type": "column", "attribute": "price" },
          { "type": "column", "attribute": "amount", "readOnly": true }
        ]
      }
    ]
  }
}
```

A declared form shows only what it names, so list every field, table and
column the person needs. The card shows the value, `Tab` and a new line pass it
by, and `change` still writes it.

`readOnly` is a matter of the view, not a protection: the server takes the value
from an agent, an import or a form of your own. Count it again in `beforeWrite`.

A required attribute that nothing fills cannot be read-only
(`form.read-only-unfilled`): set `filledByCode`, give it a `defaultValue`, or
leave the input. The date of a document is always an input.

## One formula for the form and the server

Write the formula once, in a file beside the object that imports nothing from
the server. The form code and `beforeWrite` both call it, so the amount a person
sees is the amount the server writes.

```ts
// metadata/documents/GoodsIssue/goods-issue-amounts.ts
import { multiplyDecimals, sumDecimals } from "simetra/model"

const isNumber = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number"

export function lineAmount(quantity: unknown, price: unknown): string | null {
  if (!isNumber(quantity) || !isNumber(price)) return null
  return multiplyDecimals(quantity, price, 2) ?? null
}

export function documentAmount(amounts: readonly unknown[]): string | null {
  const sum = sumDecimals(amounts.filter(isNumber))
  return sum === undefined ? null : lineAmount(sum, 1)
}
```

Never multiply or add money with `Number`. `multiplyDecimals(a, b, scale)`
rounds half away from zero, as Postgres `numeric` does, and `sumDecimals(values)`
is exact. Both take and return decimal text and give `undefined` for a value
that is not a number.

The server counts again and ignores the amounts it was sent. A line of an
`update` may leave a key out; the stored value of that attribute then stays, so
count with the stored one:

```ts
// metadata/documents/GoodsIssue/GoodsIssue.module.ts
import { defineObjectModule, type HookContext } from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

type Line = Record<string, unknown>

// The server compares line ids without regard to letter case.
const keyOf = (line: Line) => String(line.ref).toLowerCase()

async function storedLines(ctx: HookContext) {
  if (ctx.isNew) return new Map<string, Line>()
  const { rows } = await ctx.read({
    object: ctx.object,
    id: ctx.id,
    tabularSections: ["lines"],
  })
  const sections = rows[0]?.tabularSections as { lines: Line[] } | undefined
  return new Map(sections?.lines.map((line) => [keyOf(line), line]))
}

export const goodsIssue = defineObjectModule<Documents.GoodsIssue>({
  async beforeWrite({ ctx, draft }) {
    const sent = draft.tabularSections?.lines
    if (sent === undefined) {
      // No lines in the operation: the stored amount stays.
      if (draft.values === undefined) return draft
      const { amount: _sent, ...values } = draft.values
      return { ...draft, values }
    }
    const stored = await storedLines(ctx)
    const lines = sent.map((line) => {
      const { quantity, price } = { ...stored.get(keyOf(line)), ...line }
      return { ...line, amount: lineAmount(quantity, price) }
    })
    return {
      ...draft,
      values: {
        ...draft.values,
        amount: documentAmount(lines.map((line) => line.amount)),
      },
      tabularSections: { ...draft.tabularSections, lines },
    }
  },
})
```

An object whose module has `beforeWrite` is checked by the row version, also
when an `update` carries `expectedValues` (a data writer edit with
`baseValues`, an agent's command): two people who changed different fields get
`conflict`, not a merge. Read the row again and repeat the edit.

## The form code

```ts
// metadata/documents/GoodsIssue/GoodsIssue.form.ts
import { defineObjectForm } from "simetra/ui/model"
import type { Documents } from "../../../generated/entities"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

export default defineObjectForm<Documents.GoodsIssue>({
  change({ change, draft }) {
    if (change.type === "field") return

    const amounts: (string | null | undefined)[] = []
    for (const line of draft.lines("lines")) {
      let amount = line.get("amount")
      // Only the edited line: the others keep what they show.
      if (
        change.type === "rebase" ||
        ((change.type === "cell" || change.type === "add") &&
          change.rowId === line.id)
      ) {
        const quantity = line.get("quantity")
        const price = line.get("price")
        // An input the field does not accept yet: keep the amounts.
        if (quantity === undefined || price === undefined) return
        amount = lineAmount(quantity, price)
        line.set("amount", amount)
      }
      amounts.push(amount)
    }
    if (amounts.includes(undefined)) return
    draft.set("amount", documentAmount(amounts))
  },
})
```

## When it runs and what it may write

`change` runs once an edit is completed, not on every keystroke: a choice or a
checkbox at once, typing when the person leaves the field or presses Enter,
also after a line is added, removed or moved, and as `{ type: "rebase" }` when
the person moves their edits to a newer server row. Its own writes do not call
it again. It does not run when the form opens, after a successful save, for a
folder of a catalog, or when the value is back to what it was.

- `change` is synchronous and writes through `draft` only. Do not make it
  `async` (`ui.form-handler-async`) and do not keep `draft` for later
  (`ui.form-handler-draft-closed`). A value that needs the server comes
  from the `filling` event; `beforeWrite` judges it again.
- `get` gives the value of the logical type, `null` for an empty field and
  `undefined` for a value not known or not accepted. Do not count from
  `undefined`. An empty field of a new record is `null`; a date with `autotime`
  may be a day `YYYY-MM-DD` without a time, which the server completes.
- `set` answers like an input of a person: `"ok"`, or why nothing was written —
  `"fixed"` (a field this write does not take), `"stale-row"` (the person has
  entered that place after the edit in hand, or holds it open), or the reason
  the form takes no input. A value equal to the shown one is `"ok"` and makes no
  edit.
- A field or section the object does not have throws
  `ui.form-handler-unknown-name`. `draft` cannot add or remove lines.
- When `change` throws, none of its writes stay, the edit of the person does,
  the card asks to check the dependent values until a later call succeeds or the
  edits are cancelled, and saving still works.
- The error itself goes to the `log` callback of the data runtime (`createRuntime`
  of the application; by default `console.warn` in the browser) as an entry
  `form-handler-failed` with `object`, `phase` (`load` or `change`) and `error`.
  Cover `change` with a unit test: call it with a fake `draft` and check what it
  writes.
- While the code is loading, or the lines of the record are not read, completed
  edits wait and run in order afterwards; fields stay open. A save does not wait
  for them and does not drop them: a value that changes later is an unsaved edit.
- The first save of a new record opens its card anew: the warning and the
  waiting edits end there.

## Clear a field that no longer fits

One object has one `change`; branch on what was edited. Here a changed client
clears the contract chosen for the previous one:

```ts
import { defineObjectForm } from "simetra/ui/model"
import type { Documents } from "../../../generated/entities"

export default defineObjectForm<Documents.GoodsIssue>({
  change({ change, draft }) {
    if (change.type === "field" && change.field === "client")
      draft.set("contract", null)
  },
})
```

A contract the person chose after the client stays, also when the code ran
later. To offer only
the contracts of the client, add `choice` to the attribute (`SKILL.md`).

## A form of your own

The standard card does all of this. A screen built on `createFormController`
(your own form, `SKILL.md`) gives the controller the `handler` port, says when the
code has loaded and when an edit is completed. Without the port no form code
runs.

```ts
import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import type { CatalogEntry } from "simetra/model"
import {
  createFormController,
  loadObjectForm,
  objectFormChange,
} from "simetra/ui/model"
import { objectForms } from "../generated/object-forms"

export function openGoodsIssue(
  runtime: DataRuntime,
  entry: CatalogEntry,
  id: string,
  onFailure: (error: unknown) => void
) {
  const object = "Document.GoodsIssue"
  const loader = objectForms[object]
  const writer = writerOf(runtime)
  const form = createFormController({
    entry,
    // Only for an object with the `filling` event; the types take it for any.
    fill: ({ cause, content }, options) =>
      writer.fill({ object, target: { id }, cause, content }, options),
    reader: cardReader(runtime, {
      object,
      id,
      tabularSections: entry.tabularSections.map(({ name }) => name),
    }),
    writer: {
      update: (content, base) =>
        writer.perform(object, "update", { key: id, ...base }, content),
    },
    handler: () => objectFormChange(loader),
    onHandlerError: onFailure,
  })
  void loadObjectForm(object, loader).then(() => form.handlerReady(), onFailure)
  return form
}
```

- Typing: `state.change(changes)`, then `form.commit()` on blur and on Enter.
- A choice, a checkbox, a reference: `state.change(changes, true)`.
- Forgotten `commit` loses no input, but the dependent values stay old until the
  next change in another place or a save.
- Name every tabular section in the reader, or the form code never runs.
- `fill` and what `state.fill` says — "Values the server fills in" of the
  reference on your own form (`SKILL.md`).
- A new record takes the same `handler` and `onHandlerError` beside its `target`,
  `open` and `writer`. Keep the one controller: it goes on as the form of the
  saved row, with the edits that still wait.
- Show `state.handlerFailed`: the dependent values may be old, also after a save.
- `loadObjectForm` asks for the module again after a failure, so a "Try again"
  button calls it once more.
