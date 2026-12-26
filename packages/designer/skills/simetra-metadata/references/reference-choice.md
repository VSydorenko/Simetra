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
- An empty own value narrows nothing. The chosen value stays when the record
  changes.
- It is a convenience, not a protection: the server does not check it
  (https://github.com/VSydorenko/Simetra/issues/1262).
