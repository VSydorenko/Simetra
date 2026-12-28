# The description a catalog requires

While a catalog requires a description, a command that creates a row must give
`description`: an empty one or one of whitespace only is refused with
`command.rejected`, problem
`fill.required` at `description`. The form shows the asterisk and puts the
refusal at the field. The rule is the same for a form, an agent (`data-command`)
and your code, for an item and for a folder.

`descriptionRequired` of the Catalog file sets it. The default is `true`,
unless another field of the role of the catalog already names the record: the
file name (`storage`), the user (`membership`), the subject and the role
(`"role": "roleAssignments"`). An explicit value wins. With `"descriptionLength": 0` there is no description and the setting
has no effect.

## An existing row without a description

- An `update` that does not name `description` saves the row as it is.
- An `update` that names it empty, or a `beforeWrite` that empties a filled one,
  is refused.
- The database does not hold the rule: the column stays `NOT NULL DEFAULT ''`,
  and direct SQL, provisioning of users and `predefinedItems` may store an empty
  description. Turning the setting on or off emits no DDL.
- `description` stays optional in the `create` input type of `entities.d.ts`,
  because a hook may give it.

## When code composes the description

A `beforeWrite` hook or a SQL handler composes it: set `false`, so a person is
not asked for a value that the code writes. While the setting is on, a command
without a description is refused even when a SQL handler would fill it: the
database would not refuse what the handler leaves empty. After a hook, judge the
result in `fillCheck`; a SQL handler runs after `fillCheck`, so it refuses an
empty result itself (`RAISE`). The hook form:

```json
"descriptionRequired": false
```

```ts
async beforeWrite({ draft, candidate }) {
  const { series, number } = candidate.values
  const description = [series, number].filter(Boolean).join(" ")
  return { ...draft, values: { ...draft.values, description } }
},
async fillCheck({ candidate }) {
  return candidate.values.description?.trim()
    ? []
    : [{ code: "description-empty", path: "description" }]
},
```

With the setting `false` a command may omit `description` (`''` is stored), but
an explicit `null` is refused with `command.invalid`. `filledByCode` does not
exist for a standard attribute. `form.required-missing` (the form has no field
for `description`) and `form.read-only-unfilled` (the field is read-only) name
the same setting: add an editable field, or set `false` when the hook or the handler
fills it.

## Deploying a change of the setting

The runtime catalogs of the host and of the database must agree on it: apply to
the database, then deploy the host at once.
