# Narrowing a reference field: `choice`

`choice` on an attribute, `{ "<attribute of the target>": "<own attribute>" }`,
narrows what the form field of that attribute offers: only targets whose named
attribute equals the value of the record. In a `GoodsIssue` with `client`, the
attribute `contract` offers the contracts of that client:

```json
{
  "name": "contract",
  "type": "Ref",
  "ref": { "kind": "Catalog", "name": "Contract" },
  "choice": { "owner": "client" }
}
```

- The attribute and both sides of a pair are single `Ref`s to one object; the two
  sides of a pair refer to the same object. An owner of several kinds does not
  qualify, and the attribute of the target is not lazy. A register attribute
  cannot set `choice`. The compiler refuses the rest with `choice.*` and
  `attribute.choice-not-allowed`.
- In a tabular section the own name is read from the row when the row declares
  it, else from the header.
- An empty own value sets no condition. The form keeps the chosen value when the
  record changes; clear it in the `beforeWrite` hook of the object module or in the form if it
  must not stay. An SQL handler of the event runs after the check, too late for it.
- The server checks it on every write command: a target that does not match is
  refused with `command.rejected`, `reason` `choice.mismatch` and one item in
  `problems` whose `path` is the attribute (`contract`, `lines.2.contract`). Send a matching target, change the
  paired attribute, or send `null`.
- The check runs when the reference or its paired attribute changes. A record
  that already breaks the rule can still be edited in its other fields. A target
  the user cannot read is refused with `command.invalid` on the same `path`.
- After you add or change `choice`, run `generate`, then update the database
  together with the new host: the rule lives in the generated write functions.
