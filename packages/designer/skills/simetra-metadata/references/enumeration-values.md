# Enumeration values: default and tone

A fixed set of states of a record is an `Enumeration` object, and the attribute
is a `Ref` to it. Do not store the state as a `String` with a check in SQL.

```json
{
  "name": "status",
  "type": "Ref",
  "ref": { "kind": "Enumeration", "name": "ClientStatus" },
  "defaultValue": "Active"
}
```

`defaultValue` names a value by its `name`; a new record starts with it, in the
form and in the database.

A value may carry a `tone`, which says what the state means:

```json
{
  "name": "Lead",
  "title": { "en": "Lead" },
  "tone": "warning"
}
```

- `tone`: `success`, `warning`, `danger`, `info` or `neutral`. It is not a
  color: the theme picks the color of a tone.
- The standard screens draw a dot of the tone before the title of the value.
  The title always stays, so color is never the only sign. A value without
  `tone` has no dot; a neutral state that needs one says `neutral`.
- Report cells show the title without the dot.
- Changing a tone changes the model hash, not compatibility: run `generate`
  and update the database; it emits no DDL.
