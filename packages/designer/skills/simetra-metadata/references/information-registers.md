# Information registers: the period and the record key

Contents: periodicity; which period for a register written by documents; read the
value before a document; a taken record key; a change of the periodicity.

An information register keeps one record per key: the scope, the dimensions and,
in a periodic register, the period.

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

A register written by posting (`"writeMode": "RecorderSubordinate"`, documents in
`recorderTypes`) takes the same values and one more, `Recorder`. Its period is the
date of the document, or `period` of the movement.

## Which period for a register written by documents

- `Recorder`: each document keeps its own record at its exact moment. Choose it
  when a document both writes the register and reads the value before itself (a
  price list, a rate indexation), or when several documents of one moment are normal.
- `Day`, `Month`, `Quarter`, `Year`: one record per key and period; a second document
  of the same period with the same key is refused.
- `Second`: like `Day`, but the value may change during the day.

With `Day` or `Second` a document that is posted again can read its own old record.
If it needs the state before itself, use `Recorder`.

An independent register has no document: `Recorder` there is
`register.recorder-periodicity`, use `Second`.

## Read the value before a document

`sliceLast` takes the document as the bound only in a `Recorder` register; in
others `recorder` is refused with `register.source-parameter`.

- In the movement query: `<register>_slice_last(d.date, '<kind label>', d.id)`.
  It runs without the rights of the user.
- In the `posting` event: `ctx.read` with `source: { virtualTable: "sliceLast",
  at: <date of the document>, recorder: { object, id } }`. It runs with the rights
  of the user: a hidden record looks absent. `inclusive: true` adds the record of
  the document itself.
- In `filling` and `beforeWrite` of a new document `at` alone is enough. Do not
  read the state before the document there when it is already posted: after a
  change of its date it still sees its old record.

The read takes no lock: two documents posted at the same time can read the same
previous value.

## Posting is refused with `register.record-key-taken`

Another movement already wrote a record with the same key: the refusal names the
register in `object` and the fields of the key in `attributes`, never the values.
Change these values, remove the repetition in the lines of the document, or unpost the document that wrote the other
record. If two documents of one day are normal for the application, the
periodicity is too coarse: use `Recorder`.

## A plan refuses to change the periodicity

A finer periodicity (`Month` to `Day` to `Second` to `Recorder`) always passes. After
a change to `Recorder` post the documents of the register again: old records stay at
the start of the old period, so a document can read its own or a later one. The rest depends
on the records, and the refusal carries their count and the query that shows them:

- `plan.register-period-untruncated`: a coarser periodicity, or another time zone
  of the project. Register with a recorder: unpost its documents, plan and apply,
  post them again. Independent register: as the owner of the database, leave one
  record per key in each new period with `period` at its start, then plan again.
  For another time zone, also together with the periodicity, first apply
  `"Second"`, move the records, then apply the zone and the periodicity you need.
- `plan.register-key-duplicates`: the change takes the period or a dimension out of
  the key, and records would repeat. Leave one record per key, or keep the field.
- `plan.not-null-violation` on a register that becomes periodic: its records have
  no period. Save them, delete them, apply, write them back with a period.

`apply.register-*` means that such records appeared after the plan, or that the
change itself wrote them (the default of a new field, or of
a field that becomes required).

An adopted table cannot be promoted into an independent register yet: the plan
refuses the primary key of the table (`plan.removal-unclassified`) and a table
without one (`plan.promotion-unsupported`). Never drop the `CHECK` of the period or the
`UNIQUE` of the key to get past a refusal.
