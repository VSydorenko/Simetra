# Search fields and mode

The object property `search` on a Catalog, a Document or a `CustomTable`
names what a person searches the object by: the search line of a list and a
reference picker.

```json
{ "search": { "fields": ["description", "code"], "mode": "startsWith" } }
```

- `fields`: logical names of header attributes, standard or custom. Omitted:
  the default fields of the kind — a Catalog's presentation field
  (`description`, or `code` with `mainPresentation: "Code"`; none when its
  length is 0) and its `code`, a Document's `number`, a `CustomTable` none. An
  object with no fields has no search. A lazy attribute is not searched.
- `mode`: `startsWith` or `contains`; `contains` when omitted.
- A `String` or `Text` field read by its start — the presentation field, or every
  field with `mode: "startsWith"` — gets a stored derived column and an index
  built by the platform (`<column>_search`); it is not an attribute, so leave
  it out of metadata files and out of `fields`. The other fields under
  `contains` have none: no index serves them.
- `startsWith` is read through an index on a bounded prefix of the lowercased
  value, with the exact condition on the full value beside it, so the result
  is the same with or without the index. It is the mode to choose for a large
  table.
- `contains` has no index: it scans the rows of the scope, so it stays fast
  only for a scope up to about a hundred thousand rows, and a request needs a
  scope equality. Without one the scan covers the whole table.
- `search` with `mode: "startsWith"` on an adopted `CustomTable` adds the derived
  column in the apply plan; it rewrites the table, so the plan marks it as a
  heavy step. Going back to `contains` drops the column; no data is lost.
