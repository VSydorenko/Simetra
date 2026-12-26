# Totals under the lines: `total`

Mark a numeric column of a tabular section with `total: true` to show its sum
under the lines of the card. Do not compute the sum in application code or
store it only to show it.

```json
{
  "name": "quantity",
  "type": "Numeric",
  "precision": 15,
  "scale": 3,
  "total": true
}
```

- `total` applies to a scalar `Integer`, `SmallInt`, `BigInt` or `Numeric`
  attribute of a tabular section; any other type or an array is refused with
  `attribute.total-type`. A header or register attribute does not take the key.
- The strip says the number of lines and the sum. One marked column is labelled
  "Total"; several are labelled with the titles of their columns.
- Only a column the form shows has a total. There is no strip when no shown
  column is marked or the section has no lines.
- A cell that is unfinished, refused, not a number or unknown to this version of
  the application gives "—" with the reason instead of a partial sum. An empty
  cell counts as zero.
- The sum is exact and is computed on the screen from the shown lines. It is not
  stored, and agents do not get it from the catalog.
- Changing `total` changes the model hash, not compatibility: run `generate`
  and update the database; it emits no DDL.
