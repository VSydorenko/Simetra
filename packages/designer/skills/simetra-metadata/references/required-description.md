# The description a catalog requires

While a catalog requires a description, a command that creates a row must give
`description`: an empty one or one of whitespace only is refused with
`command.rejected`, problem
`fill.required` at `description`. The form shows the asterisk and puts the
refusal at the field. The rule is the same for a form, an agent (`data-command`)
and your code, for an item and for a folder.

`descriptionRequired` of the Catalog file sets it. The default is `true`, except
for a catalog whose rows are recognised by something else, such as one with
`storage` (the file name) or with `"role": "roleAssignments"` (the subject and
the role). With `"descriptionLength": 0` there is no description and the setting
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

Set `false` and judge the result in `fillCheck`, so a person is not asked for a
value that the hook writes:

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
the same setting: add an editable field, or set `false` when the hook fills it.

## Deploying a change of the setting

The runtime catalogs of the host and of the database must agree on it: apply to
the database, then deploy the host at once.
