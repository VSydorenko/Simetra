# List-order indexes

`indexed: true` on an attribute and a composite `indexes` entry both give a
list-order index: the scope column first (on a scoped table), the attribute
columns in the declared order, the row key last. A keyset page then reads
from the index without sorting the visible set.

- A table without a one-column row key (a register movement or totals) gets no
  key column.
- A `unique` attribute already has such an index, so no second one is made.
- An `indexed` `Ref` has one index. It serves the foreign key and equality
  (`eq`, `in`), not the order: a reference does not sort, and an enumeration
  sorts by the order of its values in the metadata, which no index has.
- Changing an existing index to this shape is a drop and a create in the
  apply plan; it needs no permission, but the table is locked while the
  index builds.
- A catalog's standard `description` is `NOT NULL DEFAULT ''` and indexed
  whenever the catalog has it (`descriptionLength` above 0). A catalog with
  `storage` orders by `fileName`, so there `fileName` is indexed instead. A command must
  give it while the catalog requires it (`descriptionRequired`).
