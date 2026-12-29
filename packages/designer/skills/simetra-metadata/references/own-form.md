# A form of your own: a document with its lines

`createFormController` from `simetra/ui/model` is the form of one record without
React. It holds what the user entered, sends it, and says after a lost answer or
a conflict what is on the server. Your screen gives it the ports, shows its state
and calls its actions. Do not keep a copy of the entered values and do not call a
data writer beside it.

## Contents

- [Open the form](#open-the-form)
- [Change the lines](#change-the-lines)
- [Show the lines](#show-the-lines)
- [Show a refusal](#show-a-refusal)
- [Values the server fills in](#values-the-server-fills-in)
- [After a lost answer](#after-a-lost-answer)
- [Known limits](#known-limits)

## Open the form

```ts
import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import type { CatalogEntry } from "simetra/model"
import { createFormController } from "simetra/ui/model"

export function openNewDocument(
  runtime: DataRuntime,
  entry: CatalogEntry,
  /** `timezone` of the client catalog. */
  timezone: string,
  scope: string
) {
  const writer = writerOf(runtime)
  const object = `${entry.kind}.${entry.name}`
  return createFormController({
    target: { new: true, entry, timezone, scope },
    open: (id) =>
      cardReader(runtime, {
        object,
        id,
        tabularSections: entry.tabularSections.map(({ name }) => name),
      }),
    writer: {
      create: (key, content) =>
        writer.perform(
          object,
          "create",
          { new: true, ...(key === undefined ? {} : { key }) },
          content
        ),
      update: (key, content, base) =>
        writer.perform(object, "update", { key, ...base }, content),
      defaults: () => writer.defaults(object),
    },
  })
}
```

- `entry` is the object in the client catalog. An object without a scope, and the
  root of a scope kind, take no `scope`.
- `open` must name every tabular section of the object. A reader that leaves one
  out is an error, `ui.new-record-section-not-read`.
- An object with `presentation.changeHandler` also needs `handler`,
  `handlerReady()` and `commit()`: "A form of your own" in the reference on form
  code (`SKILL.md`).
- An object that declares the `filling` event also needs the port `fill` and
  `commit()`: [Values the server fills in](#values-the-server-fills-in).
- Pass `content` of `create` and `update` to `perform` unchanged: it holds the
  header values and the lines. Do not call `writer.create` or `writer.update`
  here, they take no lines.

The form of a saved record takes `entry`, one reader and an `update` without a key:

```ts
createFormController({
  entry,
  reader: cardReader(runtime, {
    object,
    id,
    tabularSections: entry.tabularSections.map(({ name }) => name),
  }),
  writer: {
    update: (content, base) =>
      writer.perform(object, "update", { key: id, ...base }, content),
  },
})
```

Name every tabular section here too: the lines of one the reader leaves out stay
blocked. A save replaces each edited section whole. If someone else changed the
record since the edit began, the save gives `conflict` and writes nothing.

In React open the form once with `useState(() => openNewDocument(…))` and read it
with `useSyncExternalStore(form.subscribe, form.getState, form.getState)`. Another
record is another component instance: give it another `key`.

## Change the lines

Header fields and lines go through one call, and several changes in it are one
update of the screen:

```ts
state.change([{ field: "comment", value: "urgent" }])
state.change([{ section: "lines", type: "add", values: { qty: 1 } }])
state.change([
  { section: "lines", type: "cell", rowId, attribute: "qty", value: 2 },
])
state.change([{ section: "lines", type: "remove", rowId }])
state.change([{ section: "lines", type: "order", rowIds: [second, first] }])
```

`add` appends a line. It starts with the `defaultValue` of its attributes, by the
same rule as the header of a new record; a `fill` is left to the database.
`values` go over the defaults, also `null`, and the form keeps its own copy of
them. An attribute no write takes, or the line key, in `values` gives the answer
`"fixed"`, and no line is added. So a line with quantity 1 is one call, not `add`
and then `cell`.

The form gives the key of the line, and every retry of the save sends the same
one, so a repeated save never doubles a line. The answer of `add` is `"ok"`, not
the key; after it the new line is the last one:

```ts
const [answer] = form
  .getState()
  .change([{ section: "lines", type: "add", values: { qty: 1 } }])
if (answer === "ok") {
  const rowId = form.getState().sections.lines!.lines.at(-1)!.key
}
```

`change` answers every change by its place. Show each answer that is not `"ok"`:
the input was not taken. A value your parser refuses goes in with `error`, the
refusal of `encodeItemValue` from `simetra/model`; the form keeps the raw text
and does not save until it is corrected. An empty cell is `null`; `undefined`
without an `error` is refused as `command.invalid` at the cell.

## Show the lines

`state.sections[name]` is one section:

| Field        | What to show                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `lines`      | the lines in this order; `key` names a line, `values` holds it by logical names                                                              |
| `edited`     | the entered lines are not saved yet: leaving the form would lose them                                                                        |
| `blocked`    | why no line can be edited now; disable the inputs and show `lines.<reason>`                                                                  |
| `lineErrors` | the refusals of your parser: `lineErrors[key]?.[attribute]`, beside the cell                                                                 |
| `error`      | the refusal of the server about the section, above it; with reasons only the one about the whole section ([Show a refusal](#show-a-refusal)) |
| `server`     | in `conflict`: the server lines beside the entered ones                                                                                      |

`readOnly` of a `field` or a `column` in the declared form is for the view: your
form shows the value without an input. `formLayout` from `simetra/ui/model` names
them in `readOnly` beside `names` and `columns`; the controller does not refuse
an input there. A value the form code wrote and the field does not take stays in
`fieldErrors` or `lineErrors` and holds the save: show it beside the value.

| `blocked`   | Meaning                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------ |
| `"root"`    | a new root of a scope takes no lines: save it first                                              |
| `"filling"` | a new record waits for its first values from the server; its header takes no input either        |
| `"saving"`  | a save left, and the lines it wrote are not read yet: `beforeWrite` may have changed any of them |
| `"unread"`  | the lines of the shown version are not read whole yet                                            |
| `"ahead"`   | the edits began over an older version than the shown one: only `cancel` opens the lines          |

`"root"`, `"filling"` and `"saving"` close every section. `"unread"` and `"ahead"` close one
section, never one the user has edited already. A `change` call with a change of
lines of a blocked section applies nothing, not even its header fields, and
answers the reason for each change.

Show `reread` ("Read again") whenever the state has it, at any `stage`. When the
save succeeded but the read of its lines failed, `blocked` stays `"saving"`, also
at `stage: "existing"`, and without the button the user cannot ask for them again.

Ask `isUnknownValue(line.values, name)` from `simetra/data` before you show an
empty cell. `true` means that the server sent a value this version of the
application does not know, such as a new enumeration label: show `value.unknown`.

## Show a refusal

Resolve every text with `resolveText(key, { locale })` and a title with
`resolveTitle`.

A write refused with `command.rejected` (the empty attributes, what
`ctx.reject` or `fillCheck` found) gives `state.reasons`, also when there is one
reason. Show each of them, not `state.error`:

- `reason.place` is `{ field }` or `{ section, rowId?, field? }`; `rowId` is the
  `key` of a line. No `rowId` — the whole section (`field` is then the column the
  refusal named). No `place` — the whole record. A line may be gone from your
  screen: show such a reason in your common list, as every reason whose place the
  user does not see or cannot edit.
- `reason.refusal` is the refusal with this reason alone; `reason.index` is a
  stable key for it.
- A reason disappears when the value of its place changes after the refusal came,
  and a removed line takes its reasons along. A reason without a place stays
  until the next write. Reasons do not block a save or a post.
- `state.reasonsTotal` is how many came, `state.reasons.length` how many are
  left; `state.reasonsCut` — there were more than a refusal carries, so say that
  not all are shown.

A reason about a line or a cell is only in `state.reasons`: neither
`FormSection.error` nor `lineErrors` has it. `fieldErrors` and
`FormSection.error` also carry the first open reason of a field or of a whole
section: skip an entry that is the same object as some `reason.refusal`, and show
the rest — `fieldErrors` also holds the values your parser refused, which block a
save.

A refusal of another code, and a `command.rejected` whose `fate` is `unknown` or
`applied`, give no reasons: show `FormSection.error`, `fieldErrors` or
`state.error`, each once. The refusal of a section or of a field is then the same
object as `state.error`, and `refusalPlaces(state.error, entry)` gives its
place.

The text of `reason.refusal` is `applicationReason(refusal, { locale })`, the
words of the application from `ctx.reject` or `fillCheck`, ready to show; without
them resolve `consequenceText(refusal, entry).key`. All are from
`simetra/ui/model`. A React form may render `RefusalText` from `simetra/ui` with
`error: reason.refusal` and `object: entry`. Given a whole refusal, for example
outside your form, it says the first reason and how many more there are.

A `command.conflict` whose `state.error.object` is another object or a register is
not a conflict of this record: a hook of the save or of the posting wrote data
that someone else had just changed. Nothing was saved, `state` is `"failed"`, not
`"conflict"`, and the entered values stay, so the user presses "Save" or "Post"
again. With `entry` the text says "related data"; without it, "someone else
changed this". Tell the two apart by `state.state`, never by the code of the
error.

## Values the server fills in

An object that declares the `filling` event needs the port `fill` beside
`writer`, or `createFormController` throws `ui.form-fill-missing`: without it a
record would be saved with the values missing. The form asks by itself, when a
new record opens and when a person completes an edit of a `whenChanged`
attribute. So call `form.commit()` on blur and on Enter also when the object has
no form code.

```ts
import type { FillPorts } from "simetra/ui/model"

// Beside `writer`, over the same `runtime`, `object` and `scope`.
const fill: FillPorts["fill"] = ({ key, cause, content }, options) =>
  writerOf(runtime).fill(
    {
      object,
      // No key — the record is not saved yet; `scope` is that of `target`.
      target: key === undefined ? { new: true, scope } : { id: key },
      cause,
      content,
    },
    options
  )
```

| `state.fill`       | What to do                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `opening`          | the new record is not filled yet: show the fields without inputs (`change` answers `"filling"`) and no save                                                                                                        |
| `status: "asking"` | with `opening`, `waits` or `retrying` say that the values are on the way (`state.filling`)                                                                                                                         |
| `waits`            | the save or the post pressed meanwhile: it leaves with the answer; show that button at work, do not press it again. A failure, a new edit or a hidden row drops it, and nothing is saved: the person presses again |
| `dropped`          | a save that waited was dropped: say that nothing is saved yet (`state.notSaved`), until the next press                                                                                                             |
| `status: "failed"` | say `error` and offer `retry`; after `opening` it is the only way on, otherwise the next save writes at once                                                                                                       |

An answer never overwrites what the person changed after the request: the form
drops it and asks again. A value that has arrived stays in the form as if it was
entered, also when the right to read its source is withdrawn later; the server
judges the save.

## After a lost answer

The state tells what is offered: an action that is `undefined` is not available.

- `stage: "checking"`: the document may be on the server and is being read.
- `stage: "new"` with an error: the document is not there. A save repeats the
  attempt with the same keys: one document, every line once.
- `state: "conflict"`: the document is there, and the server row differs from what
  the form holds: the user changed something after the attempt, `beforeWrite`
  changed what a repeated attempt had sent, or someone else changed the row. For
  each section with `server`, `{ read: false }` means that the server lines are
  still being read; otherwise show `server.lines` and `server.differences`
  (`enteredOnly`, `serverOnly`, `changed`, `reordered`). A difference with
  `serverUnknown` is an unknown value, not an empty one.

  Only a section your form put lines in counts, also when they were removed or
  cancelled later. A section nobody touched has no `server`: it shows the server
  lines, such as one `beforeWrite` added, and does not stop `transfer`.

While the entered lines differ, `transfer` is not available and `cancel`, "Take
server version", drops them. Say so before the user presses it:

```ts
const names = entry.tabularSections
  .filter(({ name }) => state.transferBlockedBy.has(name))
  .map(({ name, title }) =>
    resolveTitle(`catalog.${object}.${name}`, title, name, { locale })
  )
if (names.length > 0)
  show(
    `${resolveText("lines.transferBlocked", { locale })} ${names.join(", ")}`
  )
```

## Known limits

- The line number in the `path` of `ctx.reject` and of any refusal other than the
  one of `fillCheck` and of the required attributes is the order the server saw. A
  `beforeWrite` that reorders the lines makes it another line than the user's.
- Entered lines cannot be transferred over the server ones yet
  (https://github.com/VSydorenko/Simetra/issues/1386).
