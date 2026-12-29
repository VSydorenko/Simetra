# Information registers: the period, the record key and writing records

Contents: periodicity; which period for a register written by documents; read the
value before a document; a taken record key; a change of the periodicity.

An information register keeps one record per key: the scope, the dimensions and,
in a periodic register, the period.

Contents: periodicity; writing records from code; the standard form and writing records
from your own screen (`writeRecords`); `expected`; refusals of a write; who may write; posting
refused; a plan that refuses the periodicity.

```json
{
  "kind": "InformationRegister",
  "name": "ExchangeRates",
  "periodicity": "Second",
  "dimensions": [
    {
      "name": "currency",
      "type": "Ref",
      "ref": { "kind": "Catalog", "name": "Currency" },
      "required": true
    }
  ],
  "resources": [
    {
      "name": "rate",
      "type": "Numeric",
      "precision": 15,
      "scale": 6,
      "required": true
    }
  ]
}
```

`periodicity` is `NonPeriodic` (default), `Second`, `Day`, `Month`, `Quarter` or
`Year`. The database stores `period` cut to the start of the period in the time
zone of the project: two writes of one day in a `Day` register are one record.
Choose `Second` when a value changes several times a day, `Day` when only the
date matters. Do not cut the moment yourself, and do not add an attribute with
the exact time to work around `Day`.

A register written by posting (`"writeMode": "RecorderSubordinate"`; every document
that writes it names it in its `registerMovements`, the register file names no
document) takes the same values and one more, `Recorder`. Its period is the
date of the document, or `period` of the movement.

## Which period for a register written by documents

- `Recorder`: each document keeps its own record at its exact moment. Choose it
  when a document both writes the register and reads the value before itself (a
  price list, a rate indexation), or when several documents of one moment are normal.
- `Day`, `Month`, `Quarter`, `Year`: one record per key and period; a second document
  of the same period with the same key is refused.
- `Second`: like `Day`, but the value may change during the day.

With `Day` or `Second` only the movement query reads the state before its
document. Server events can read the record of the document itself: `beforeWrite`
and `onWrite` the old one, `posting` the new one. If an event needs the state
before the document, use `Recorder`.

An independent register has no document: `Recorder` there is
`register.recorder-periodicity`, use `Second`.

## Read the value before a document

`sliceLast` takes the document as the bound only in a `Recorder` register; in
others `recorder` is refused with `register.source-parameter`.

- In the movement query: `<register>_slice_last(d.date, '<kind label>', d.id)`.
  It runs without the rights of the user, so name the scope column yourself. Take
  the value in `CROSS JOIN LATERAL (SELECT … WHERE <scope and dimensions> LIMIT 1)`:
  a plain join on the keys reads the whole history of the register each time.
- In a server event (`beforeWrite`, `onWrite`, `posting`): `ctx.read` with `source: { virtualTable: "sliceLast",
at: <date of the document>, recorder: { object, id } }`. It runs with the rights
  of the user: a hidden record looks absent. No record of the document itself is
  in the result, whatever date it had; `inclusive: true` adds them.
- In `filling` and `beforeWrite` of a new document `at` alone is enough.

The read takes no lock: two documents posted at the same time can read the same
previous value.

## Write records from code: the operation `write`

The records of an independent register have no `id` and no version. Code writes
them as a set with `runtime.run`, or with `ctx.run` in a hook other than
`beforeWrite` (it returns `null` for a `write`). `filter` names a part of the key by equality, `records` the rest
of the key and the fields, `mode` what happens to the records that exist:

- `merge` changes or inserts the records you name and leaves the others alone;
- `replace` does the same and deletes every other record under `filter`;
- `keepExisting` only inserts keys that do not exist yet (a journal).

A field you omit keeps its value in an existing record and gets the default in a
new one; `null` clears it. A record never repeats an attribute of `filter`. The
examples write prices: the scope `company`, the dimension `product`, a period
and the resource `price`.

```ts
const object = { kind: "InformationRegister", name: "Prices" } as const

// New prices of one day: one operation for the whole set.
await runtime.run(session, {
  action: "write",
  object,
  mode: "merge",
  filter: { company, period },
  records: [
    { product: bread, price: "10.50" },
    { product: milk, price: "7.00" },
  ],
  expected: [], // these keys have no records yet
})

// Replace the history of one product: read it first.
const { rows } = await runtime.read(session, {
  register: object,
  source: "records",
  where: {
    and: [
      { attribute: "company", op: "eq", value: company },
      { attribute: "product", op: "eq", value: bread },
    ],
  },
  limit: 2000,
})
// `expected` has the form of `records`: without the attributes of `filter`.
const expected = rows.map((row) => ({ period: row.period, price: row.price }))
await runtime.run(session, {
  action: "write",
  object,
  mode: "replace",
  filter: { company, product: bread },
  records: [{ period, price: "11.00" }],
  expected,
})

// Another key is another record: delete the old one and write the new one in
// one batch, so that a refusal of either leaves both as they were.
await runtime.run(session, [
  {
    action: "write",
    object,
    mode: "replace",
    filter: { company, product: bread, period: oldPeriod },
    records: [],
    expected: [{ price: "11.00" }],
  },
  {
    action: "write",
    object,
    mode: "merge",
    filter: { company, product: bread, period: newPeriod },
    records: [{ price: "11.00" }],
    expected: [],
  },
])
```

- Removal is the first operation of that batch alone: `replace` with empty
  `records`. Name the whole key, `period` included: without the period it
  deletes the whole history of the product.
- Write a set with one operation, not one `ctx.run` per record in a loop: each
  operation is a phase of the command and sends its own signal, and open views
  of the register read again on a signal.
- The price on a date is `sliceLast`: read
  `source: { virtualTable: "sliceLast", at }` and name the products in `where`
  with `in`. It gives the last record up to `at`, and no row when there is none.

## A document takes the price on its date

The price in a document is its own attribute. A later change of the register does
not change it.

- One function serves the `filling` hook and `beforeWrite`, so an agent or an
  import that names no price gets the same one as a person. It reads `sliceLast`
  with `at: ctx.at(date)` and the products in `where` with `in`, all of them in
  one read: a hook takes up to 5000 values; set `limit` to as many.
- Name the product in `whenChanged`: `["lines.product"]`. A chosen product takes its
  price on the date of the document; another date then leaves the prices as they are.
  Whether a new date should price the lines again is a decision of the application.
- Return every line: one you leave out is removed. Change only the lines whose product is
  in `cause.changed`.
- In `beforeWrite` a line without `price` gets it only when the line is new or
  names another product; otherwise a change of the quantity would change the price.
- Give the changed amounts in the same answer: form code does not run after it. A price
  the person typed while the server was counting stays, and the form code counts its amount.
- An empty price means there is no record up to that date, or the person has no
  `read` on the register: the read gives no rows, not an error. Give the role of
  the document `read` on the register, and let posting require the price.

## Show a register in the card of a record

The form of an object shows the records of a register that name the record: the
prices of a product, the movements of a product. The author declares it, the
default form does not offer it.

```json
{
  "type": "relatedList",
  "id": "<uuid>",
  "object": { "kind": "InformationRegister", "name": "ProductPrices" },
  "attribute": "product"
}
```

- `attribute` is a dimension that references the object of the form, alone or
  among several `allowedTypes`. A resource, an attribute or the recorder is
  refused with `form.related-list-target`.
- The tab is there only for a person with `read` on the register, and not for a
  new record. Every read is narrowed to the record of the card.
- A register with `sliceLast` marks the records in force today with «In force».
- With the right to write an independent register the person adds, changes and
  deletes records there; the dimension of the card is shown and cannot be changed.

## Write records from a screen: `writeRecords`

The standard screen of an independent register (`RegisterHost`) already has a
form: it adds, changes and deletes records, asks before deleting, shows a change
made by someone else and offers to keep yours or take theirs, and is read-only
without `write`. Write your own only when you need another look. Its limits:

- A role with `append` and no `write` gets no «Add»: the form needs `write`.
- A record the rights stop showing while `read` on the register stays is
  reported as deleted.
- The record has no version. After a lost answer, when a colleague meanwhile
  deleted the new record or restored the old one unchanged, the form says «not
  saved» although the attempt had landed; saving again creates the record again
  or ends in a conflict.
- A reload closes the open form, and the first «Back» after it changes nothing
  visible.

Your own screen writes with `writeRecords` of `useWriter()` (`writerOf(runtime)`
outside React), not with `runtime.run`: the call is a mutation with a status, and
the views of the register are read again after it. The operations are those of
`write`, by logical names, all over one register, and `merge` and `replace`
always take `expected`.

`expected` is what the person saw **when the edit began**: the `values` of the
shown row, kept with the typed text. The row shown at the moment of the save may
already carry a change of someone else. Pass `values` whole: the writer removes
what the server does not compare. Take the key of an existing record in `filter`
from the shown row too: the server cuts `period` to the periodicity of the
register in the time zone of the project, and another moment in `filter` than the
one in `expected` throws `data.perform-payload-invalid`.

The records of `expected`: in `merge` the shown records with the keys of
`records`, in `replace` every shown record under `filter`. A dimension named
neither in `filter` nor in a record is empty (`null`), not "any"; a required one
is refused.

```tsx
import { useState } from "react"
import type { Mutation } from "simetra/data"
import { useMutation, useResult, useWriter } from "simetra/data/react"

const register = { kind: "InformationRegister", name: "Prices" } as const

// `period` comes from the row of the list the person opened.
function PriceEditor({
  company,
  product,
  period,
}: {
  company: string
  product: string
  period: string
}) {
  // A view of one record: the whole key in `where`.
  const view = useResult({
    query: {
      register,
      source: "records",
      where: {
        and: [
          { attribute: "company", op: "eq", value: company },
          { attribute: "product", op: "eq", value: product },
          { attribute: "period", op: "eq", value: period },
        ],
      },
    },
  })
  const writer = useWriter()
  const [edit, setEdit] = useState<{
    price: string
    expected: readonly Readonly<Record<string, unknown>>[]
  }>()
  const [saving, setSaving] = useState<Mutation>()
  const status = useMutation(saving)

  // Judge the view only when both hold.
  const confirmed = view.status === "ready" && !view.isUnconfirmed
  const row = view.rows[0]

  const begin = () =>
    row && setEdit({ price: String(row.values.price), expected: [row.values] })

  const refused = status?.state === "conflict" || status?.state === "unknown"
  // Someone deleted the record while it was edited: say so and write nothing.
  // `merge` with `expected: []` would create it again with the price alone.
  const removed = refused && confirmed && !row

  // Only the person calls this, from the Save button, never an effect: a repeat
  // on its own would erase the change of someone else.
  const save = () => {
    if (!edit || status?.state === "pending") return
    let { expected } = edit
    if (refused) {
      // The screen already shows the re-read value next to the typed one, and
      // the person saves again.
      if (!confirmed || !row) return
      expected = [row.values]
      if (status.state === "conflict") status.cancel()
      else status.dismiss()
      setEdit({ ...edit, expected })
    }
    setSaving(
      writer.writeRecords("InformationRegister.Prices", [
        {
          mode: "merge",
          filter: { company, product, period },
          records: [{ price: edit.price }],
          expected,
        },
      ])
    )
  }
  // …render the input, the buttons and, when `confirmed`, the current value;
  // when `removed`, "The record was deleted" instead of Save.
}
```

`useResult` takes `{ kind, name }`, `writeRecords` takes `"Kind.Name"`.

A mount over rows nobody watched any more reads them again by itself: they stay
on the screen with `isUnconfirmed` until the answer. Do not call `refresh()` in
an effect on mount: it is a second request.

A new record is `merge` with `expected: []`, not `keepExisting`: `keepExisting`
leaves an occupied key alone without a word and the write ends `ok`. To find the
record of that key afterwards, ask for the cut `period` (the start of the period
in the time zone of the project), not for the typed moment.

The views keep the previous values until the answer, and two writes of one
record do not wait for each other, so disable Save while `status?.state` is
`"pending"`. The status after the answer:

| `state`    | Meaning                                                   | What the screen does                                                                                                                                                                                          |
| ---------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settled`  | written                                                   | close the editor                                                                                                                                                                                              |
| `conflict` | the record differs from `expected`, nothing is written    | wait for `confirmed`, show that value next to the typed one; only when the person saves again, `cancel()` and write with the shown row as `expected`. No row: the record was deleted; say so and do not write |
| `unknown`  | the answer is lost, the write may stand                   | wait for `confirmed` and compare; if the typed value is not there, the person saves again as after `conflict` (`dismiss()`); no row means the same as there                                                   |
| `failed`   | refused, nothing is written; the views are not read again | show `status.error`, `cancel()`                                                                                                                                                                               |
| `dropped`  | the runtime closed before the answer                      | nothing to repeat on this runtime                                                                                                                                                                             |

To bring a deleted record back, add a new one: `merge` with `expected: []`
and every field in `records`, not only the edited one.

There is no `retry` and no `overwrite`: a repeat is a new call. A repeat with the
old `expected` does no harm: if the first write reached the database, it ends in
`conflict`. `error.operationIndex` names the refused operation.

Change of a key and removal are the same two operations as in code, above. The
second record is a new one: it carries **every field to keep**, because a field
it leaves out gets the default, not the old value.

```ts
writer.writeRecords("InformationRegister.Prices", [
  {
    mode: "replace",
    filter: { company, product, period: seen.period },
    records: [],
    expected: [seen], // `values` of the row when the edit began
  },
  {
    mode: "merge",
    filter: { company, product, period: newPeriod },
    records: [{ price }], // every resource and attribute to keep
    expected: [],
  },
])
```

Removal is the first operation alone.

## `expected`: do not erase a change of someone else

`expected` holds the records as you read them; `[]` states that there are none.
When the database holds something else, nothing is written and the command fails
with `command.conflict`: read again and decide. In `merge` name the same fields
as in `records`; in `replace` name every record under `filter`, and those it
deletes with all their fields. `keepExisting` takes no `expected`.

Code of the application may omit it in `merge` and `replace`, for example an
import whose source is the only truth. The price: the last writer wins. A
`merge` silently overwrites a value a person has just changed, and a `replace`
also deletes a record added after your read. Over the wire these modes without
it are refused with `command.invalid`, `reason: "expected-required"`, and
`data-command` refuses such an input with the same code in its text.

## Refusals of a write

- `path` with `pathKind: "record"` is a place in the input: `filter.<attribute>`,
  `records.<i>.<attribute>` or `expected.<i>.<attribute>`, `<i>` from 0. A scoped
  register always needs its scope in `filter`; the scope, the period and a
  required dimension never take `null`.
- `operationIndex` is the position of the refused `write` in the batch; a refusal
  through `ctx.run` has none and names the register in `object`.
- `NOT NULL` and `CHECK` come as `command.constraint` with the fields in
  `attributes`, without the number of the record.

## Who may write

`merge` and `replace` need the action `write`, which requires `read` and
`append`; `keepExisting` needs `append` alone. A role assigned in a scope only
reads a register without a scope: prices without a scope are written by a global
role. Tariffs that each tenant keeps for itself belong in a register with a
`scope`.

## Posting is refused with `register.record-key-taken`

Another movement already wrote a record with the same key: the refusal names the
register in `object` and the fields of the key in `attributes`, never the values.
Change these values, remove the repetition in the lines of the document, or unpost the document that wrote the other
record. If two documents of one day are normal for the application, the
periodicity is too coarse: use `Recorder`.

## A plan refuses to change the periodicity

A finer periodicity (`Month` to `Day` to `Second` to `Recorder`) always passes. After
a change to `Recorder` post the documents of the register again: old records stay at
the start of the old period, so a document can read the value of a later one. The rest depends
on the records, and the refusal carries their count and the query that shows them:

- `plan.register-period-untruncated`: a coarser periodicity, or another time zone
  of the project. Register with a recorder: unpost its documents, plan and apply,
  post them again. Independent register: leave one record per key in each new
  period with `period` at its start, then plan again. Do it with SQL as the owner
  of the database, or with one batch of `write`: `replace` with the whole key and
  empty `records` for each record to remove, then `merge` at the start of the
  period, with every field to keep. A batch holds up to 500 operations: send more
  records in several batches, name the whole key of each record and keep all
  operations on one key in one batch. Records older than this rule are changed only with SQL.
  For another time zone, also together with the periodicity, first apply
  `"Second"`, move the records, then apply the zone and the periodicity you need.
- `plan.register-key-duplicates`: the change takes the period, a dimension or (from `Recorder`) the document out of
  the key, and records would repeat. Leave one record per key, or keep the field.
  A `replace` that removes a record names its whole key, `period` included.
- `plan.not-null-violation` on a register that becomes periodic: its records have
  no period. Save them, delete them, apply, write them back with a period: with
  SQL or with `merge`.

The operation runs with the rights of its user, in each tenant separately, and
only when the applied metadata already gives the register `operations.write`;
otherwise use SQL.

`apply.register-*` means that such records appeared after the plan, or that the
change itself wrote them (the default of a new field, or of
a field that becomes required).

An adopted table cannot be promoted into an independent register yet: the plan
refuses the primary key of the table (`plan.removal-unclassified`) and a table
without one (`plan.promotion-unsupported`). Never drop the `CHECK` of the period or the
`UNIQUE` of the key to get past a refusal.
