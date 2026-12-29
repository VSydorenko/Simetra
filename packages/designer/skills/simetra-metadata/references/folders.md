# Catalog with folders

`"hierarchyType": "FoldersAndItems"` makes each row of a catalog a folder or an
item (`isFolder`). The database holds the rules for every writer: a form, an
agent, an import, your SQL.

- `isFolder` is set only in `create`; no later write changes it
  (`folder.fixed`). To turn an item into a folder, create a new folder.
- The parent of any row is a folder (`folder.parent`). A tree of equal rows is
  `"ItemsOnly"`.
- A folder has only standard attributes. Its own attributes are `NULL`
  (`folder.attribute` for an explicit value), and it has no lines in a tabular
  section (`folder.lines`; an empty array is accepted). It takes no
  `defaultValue` of an own attribute.
- `required` binds the items only: the column is nullable, a CHECK holds the
  rule, and the type in `entities.d.ts` has `| null`. The catalog says
  `requiredForItem` instead of `required`. `description` is a standard
  attribute, so a folder needs it as well (`descriptionRequired`).
- A CHECK of the SQL module (a row rule) does not judge folders.
- `role` and `membership` do not go with folders
  (`catalog.folders-incompatible`).

Application code that fills own attributes must skip folders. Do it in the
`beforeWrite` hook of the object module: the kernel judges the input after it.
An SQL handler runs after that judgment, so its value in a folder ends as
`command.constraint`.

## Rights

A role whose extent is an own attribute (an `access` dimension, `own` through an
attribute such as `assignee`) neither sees nor creates folders: the attribute is
empty there. `own` through `createdBy` or `owner` works for folders too. Give
`read` with extent `any` to a role that needs the whole tree.

## A plan refuses with `plan.folder-*`

The plan never erases or moves existing data. The refusal names the table, the
attribute, the number of rows and the first keys, and its hint lists the steps
for that case. In short:

- `plan.folder-values`, an optional attribute: on the previous platform version
  clear it in the folders with the SQL of the refusal, then update.
- `plan.folder-values`, a required attribute: the column is still `NOT NULL`. Stay
  on the previous version, remove `required`, plan and apply (the plan asks for a
  relaxation permission), clear the folders, put `required` back, update.
- `plan.folder-item-empty`: give the attribute a `defaultValue` (the plan writes
  it to the items only), or fill the items before you set `required`.
- `plan.folder-item-parent`: `"ItemsOnly"` becomes `"FoldersAndItems"`, or an old
  tree has items as parents. Clear these parents, apply, create folders, move the
  items into them.
- `plan.folder-lines`: delete the lines of the folders or move them to items.

`apply.folder-violation` means that such rows appeared after the plan: nothing
was written, plan again.
