# Reports: `Report`

Contents: when to declare one; the file; fields and measures; a field your code computes; formulas;
changing a report in use;
variants; period and document; the look of a variant; on a card and on your own screen; the menu of a number; scope and rights; the request and the answer; refusals.

A report declares how to total an accumulation register: fields to group and
filter by, measures, and ready settings. The platform counts the numbers under
the rights of the reader, for a person and for an agent. Do not write your own
SQL, view or totals in application code for it.

## The file

`reports/<Name>/<Name>.meta.json`. A report has no table: `physicalName` and
`schema` are refused. `simetra fix` fills in missing ids and the `kindLabel`.

```json
{
  "kind": "Report",
  "name": "StockFlow",
  "scope": "org",
  "title": { "en": "Stock flow" },
  "sources": [
    {
      "name": "stock",
      "object": { "kind": "AccumulationRegister", "name": "Stock" }
    }
  ],
  "fields": [
    { "name": "warehouse", "from": { "stock": "warehouse" } },
    { "name": "product", "from": { "stock": "product" } }
  ],
  "measures": [
    {
      "name": "opening",
      "title": { "en": "Opening" },
      "source": "stock",
      "resource": "quantity",
      "value": "opening",
      "onlyBy": ["product"]
    },
    {
      "name": "closing",
      "title": { "en": "Closing" },
      "source": "stock",
      "resource": "quantity",
      "value": "closing",
      "onlyBy": ["product"]
    },
    {
      "name": "growth",
      "title": { "en": "Growth, %" },
      "formula": "(closing - opening) / opening * 100",
      "scale": 1
    }
  ],
  "variants": [
    {
      "name": "main",
      "title": { "en": "By warehouse" },
      "period": { "named": "thisMonth" },
      "parts": [
        { "rows": [{ "field": "warehouse", "rows": [{ "field": "product" }] }] }
      ],
      "measures": ["opening", "closing", "growth"],
      "order": [{ "by": "closing", "direction": "desc" }]
    }
  ]
}
```

- `sources`: exactly one, an `AccumulationRegister` (`report.source-count`,
  `report.source-kind`).
- The names of sources, fields, measures and variants are one namespace; a repeated name
  is `identity.name-duplicate`.
- `title` and `description` go on the report, its fields, measures and
  variants, not on a source; a part of a variant has a `title` only. A field without a title takes the title of its
  dimension or of the attribute it takes; a measure and a variant show their `name`, so give them a title.
- `rename` rewrites formulas and references of the report.

## Fields and measures

- A field takes a dimension of the register, or its scope: name the scope kind
  (`"from": { "stock": "org" }`). Two fields with the same `from` are
  `report.duplicate`.
- A field may take an attribute of the object a dimension refers to, or of an
  object further on: write a path of 2 to 6 names, the dimension and then the
  attributes, own or standard (`["product", "parent", "code"]`):

```json
{
  "name": "productGroup",
  "title": { "en": "Product group" },
  "from": { "stock": ["product", "parent"] }
}
```

- It groups, filters and orders like any field, by the value the object has
  now: move a product to another group and the past months move with it.
- Every name but the last must refer to one kind of object. A path of another
  length, one that starts with the scope, or goes on after a name with several
  kinds of target or with none, is `report.path-length`. A name the register or a target
  does not have, and a target outside the runtime catalog (an adopted table), also
  of the last name or of a plain dimension, is `report.field-unknown`; a type that cannot be grouped by (`Json`, an array, a
  lazy attribute, the key, the version) is `report.field-type`.
- A row the reader may not see keeps its numbers, in one group `noAccess` for
  all such rows, on whatever step of the path it stands. No condition by this
  field is true for it, not even under `not`. So give the readers of the report
  `read` of every object on the path.
- A person and an agent may take any such path without a declaration (see "The
  request and the answer"), so declare a field for a name, a description or a
  variant, not to allow it. Rights decide what they see.
- An aggregate names `source`, `resource` and `value`. A register of balances
  has `opening`, `receipt`, `expense` and `closing`; a register of turnovers
  has `turnover` (`report.measure-value`).
- `onlyBy` names the fields without which the measure has no sense: kilograms
  of one product and pieces of another do not add up. A total without such a
  field answers `notApplicable`, unless the filters hold the field to one value
  (`eq`, `isNull` or `in` with one value, joined by "and"). A computed measure inherits it.
  A field whose path goes on from a present one is present too: a product has one unit, so a
  measure with `"onlyBy": ["unit"]` has its number in a row of `product`, with or without the unit
  beside it. A field your code computes goes on from its object. Never the other way: a unit
  tells no product.

## A field your code computes

A value no attribute holds (a class ABC, a segment by the last purchase) is a field with
`computed` instead of `from`. People and agents group, filter, order and drill down by it as by an
attribute of its object.

```json
{
  "name": "abcClass",
  "title": { "en": "ABC class" },
  "computed": { "of": ["product"], "type": { "type": "String", "length": 1 } }
}
```

`of` is the path to the object the value belongs to: a dimension and references after it, 1 to 5
names. `type` is one a report can group by: no array, no reference to several kinds, no text without a
length. A `Ref` to an enumeration gives the person a list to filter by. The screen shows
the field as "Product.ABC class", so do not repeat the object in `title`. A path does not go on after it.
When a person picks a field, it stands last among the attributes of its object, marked "added by the developer".

The function of the same name stands in `<Name>.module.ts` beside the report:

```ts
import { defineReportModule } from "simetra/model"

export default defineReportModule({
  fields: {
    async abcClass({ ctx, ids }) {
      // Every product, not only `ids`: see the rule below.
      const { groups } = await ctx.read({
        register: { kind: "AccumulationRegister", name: "Sales" },
        source: { virtualTable: "turnovers", from: null, to: null },
        groupBy: [{ attribute: "product" }],
        sum: ["amount"],
      })
      const sold = groups
        .map(({ key, sum }) => ({
          id: String(key.product),
          amount: Number(sum?.amount),
        }))
        .sort((a, b) => b.amount - a.amount || (a.id < b.id ? -1 : 1))
      const total = sold.reduce((sum, { amount }) => sum + amount, 0)
      const classes = new Map<string, string>()
      let before = 0
      for (const { id, amount } of sold) {
        const share = before / total
        classes.set(id, share < 0.8 ? "A" : share < 0.95 ? "B" : "C")
        before += amount
      }
      return new Map(ids.map((id) => [id, classes.get(id) ?? "C"]))
    },
  },
})
```

- **The value depends on the object alone.** `ids` says whom the report asks about, not who there
  is: a filter, a drill-down and the rights of the person make it shorter. A class counted among
  `ids` would be A for the one product of a drill-down, and its number would differ from
  the cell. Read the whole with `ctx.read`, as above.
- The function gets neither the period nor the filters of the report, for the same reason. Take
  a period of your own, such as the last 12 months from `ctx.at()`.
- Return a `Map` from the asked id to a value of `type`: `Numeric` is a text, a value of an
  enumeration is its name, a reference is an id. No key, or `null`, is an empty value. Another key or
  type fails the report (`report-computed-failed`).
- `ctx` only reads: `user`, `act`, `read`, `at`, `diagnose`. `read` gives what the person may read, a
  pinned agent only what is in its scopes: an object closed to the person comes without rows. It
  may give more than the report: a tenant the person reads without `use` of this report. What you return
  is shown as it is, so return nothing closed.
- One `ctx.read` with `in` takes all the `ids`. With `groupBy` it gives at most 5 000 groups, more
  is refused: over more objects sum in parts with `in`, or keep the value in the catalog.
- A report takes at most 4 such fields, and one `of` leads to at most 5 000 objects: fields with the
  same `of` share the list. The time of the code is of the budget of the report.
- Several reports share a value through an ordinary function their modules call.
- Under one `id` the content is fixed: `of` and `type`. The code may change.
- After adding the field generate the catalogs; the host passes the generated `objectModules`.
  Apply the database first, then start the host at once: the old host does not read the new catalog.

`report.field-value` — both `from` and `computed`, or neither; `report.module-missing` — no module
file beside the report; `report.module-unused` — a module without such a field;
`report.computed-fields` — a variant names more than 4. The start of the host checks the functions against
the fields: `object-modules.report-field-missing`, `object-modules.report-field-undeclared`.

## Formulas

- Names of measures of this report, computed ones too (`result / income * 100`),
  numbers, `+ - * /`, parentheses and unary minus. A
  comparison, a text or `null` is `report.formula-operation`, a sign outside the
  grammar `report.formula-syntax`, an unknown name `report.name-unknown`.
- `*` needs a number on one side: price times quantity is wrong on a total.
- The formula is computed on every level from the totals of that level, so a
  percentage of a total is right. A divisor that turns out to be zero
  gives `undefined`, not an error; a literal zero is refused.
- `scale` (at most 30) is the number of decimal places. It is required with a
  division, or when a component has no declared scale (`report.formula-scale`).
  Rounding happens once, at the end.
- A measure may not be called `sum`, `count`, `doc`, `row`, `true`, `false`,
  `null`, `and`, `or` or `not` (`report.name-reserved`).

## Changing a report in use

A saved variant of a person names fields and measures by `id`, so the content
under an `id` never changes: another number would show under the old title.
`simetra compile` compares the file with the last commit and refuses with
`report.content-changed`. A change that is already committed is seen only with
`simetra compile --base origin/main`, so CI runs that.

- Fixed: `object` of a source; every value in `from` of a field, `of` and `type` in `computed`; `source`,
  `resource` and `value` of an aggregate; the formula of a computed measure.
- Free: names, titles, order, `scale`, `onlyBy`, the variants; a rename with
  `simetra rename`, also of the register, its dimensions and resources.

To fix a wrong formula, make it a new measure in the same place: remove its
`id`, write the old one in `replaces`, change the formula, and run `simetra fix`,
which gives the new `id`:

```json
{
  "name": "growth",
  "replaces": ["<old id>"],
  "formula": "(closing - opening) / opening * 100",
  "scale": 1
}
```

- A computed measure over a measure with a new `id` needs a new `id` too.
- Only a field and a measure have `replaces`. A source over another register
  gets a new `id` without it, and so do all its fields and measures, with it.
- `replaces` names ids that no element of the report has, each once, a field
  for a field and a measure for a measure. A field replaces only one with the same
  values: the same target objects or the same type. Otherwise leave the old `id` out: a
  saved variant with it stops and asks the person, instead of a filter that filters nothing. Keep the ids that are there: a
  replacement passes them to the next one (`report.replaces`).

## Variants

- At least one with at least one measure; the first is the default
  (`report.variant-empty`).
- `period`: `named` (`today`, `yesterday`, `thisMonth`, `previousMonth`,
  `thisQuarter`, `previousQuarter`, `thisYear`, `previousYear`), or `from` and
  `to` — dates in the time zone of the project, both included, `null` is an open
  bound. A request with
  year `0000` is refused.
- `parts`: the tables of the report, one under another. A part has a tree of
  fields in `rows` and, to be a table, another in `cols`; without `cols` it is a
  list. `"rows": []` gives the grand total only; an empty `cols` is
  `report.part-empty`. A part may have a `title` (localized).
- Its own `measures` and `order` stand instead of those of the variant; its own
  `filters` are added to them.
- A person saves variants of their own when the application has the catalog of
  personal variants (people-and-rights.md). A saved variant is a whole copy: a
  measure or a filter you add to a variant later does not reach it. Put a
  condition without which a number is wrong into the register, or into a
  right — not into `filters` of a variant.
- A node of a tree is `{ "field": "<name>", "step"?, "with"?, "rows"?, "order"?, "filters"?, "format"? }`. `rows` are the
  fields inside this one, next to each other, in the columns too. A node without
  fields inside has no `rows`; an empty list there is `report.part-empty`.
  `field` names a declared field, `period` or `recorder`.
  - One inside another: `[{ "field": "warehouse", "rows": [{ "field": "product" }] }]`
    — products under each warehouse.
  - Side by side: `[{ "field": "warehouse", "rows": [{ "field": "product" },
{ "field": "period", "step": "month" }] }]` — under each warehouse all its
    products, then all its months.
  - In one row: `{ "field": "product", "with": [{ "field": "unit" }] }` — "Bolt M8, pcs". There is
    a row for every set of their values and none for `product` alone. The order, filters, look and
    fields inside are one for the row, and `order` may name any of its fields. `period` has no
    other field in its row, and `recorder` stands only first, as `field` (`report.pair-field`);
    an empty `with` is `report.part-empty`. Use it for a value that belongs to the first field
    (a unit, a code) or where the level above says nothing; when people want the total of the first
    field, nest the second inside it.
- What a field has of its own:
  - `filters` narrow its rows and everything inside it. The rows above it still
    count all the data, so a warehouse stays with its whole number over only the
    products that pass; put a filter that must narrow every number into the part.
    A filter by a measure drops a row of the field with all under it.
  - `order` stands instead of the order of the part, for the rows of this field
    alone; fields inside it keep that of the part.
  - `format` adds rules of look for the rows (in `cols`, the columns) of this field.
  - In `cols` neither `filters` nor `order` of a field names a measure
    (`report.columns-measure`): a column has a number of its own in every row.

```json
{
  "rows": [
    {
      "field": "warehouse",
      "rows": [
        {
          "field": "product",
          "filters": [
            {
              "where": { "attribute": "product", "op": "ne", "value": "<uuid>" }
            }
          ],
          "order": [{ "by": "closing", "direction": "asc" }]
        }
      ]
    }
  ]
}
```

- A group by `period` takes `step` (`report.period-step`), see "Period and
  document".
- A group by `period` in the rows, a balance and two or more branches of `cols`
  do not go together (`report.blocks-balance`): keep one branch of columns, or
  show turnovers, or put the period into `cols`.
- `filters`: `[{ "where": <condition> }]`, the condition tree of a read where
  `attribute` is a field or a measure of the report; several are joined by "and". A field
  that is not grouped still filters. An unknown operator is
  `condition.operator-unknown`. A filter does not name `period`: narrow the
  `period` of the variant (`report.filter-period`).
- A filter by a measure hides rows: `{ "where": { "attribute": "closing", "op": "gt", "value": "0" } }`,
  the value is a decimal text. It judges the total column of a row
  after the numbers are counted. A row that fails is hidden, unless a row under it is shown; a cell
  without a number never passes. Totals and columns stay those of all the data, and the measure
  need not be shown. One filter names either fields or measures (`report.filter-mixed`): write two.
- `order`: by a field or a measure, shown or not. A field that the part does not
  group by has no effect. The default is by the fields, ascending. A measure
  orders the rows by their total column and never the columns: periods stand by
  date.
- A measure and an `order` member do not repeat. A field (with its `step`) does
  not stand twice on the way from the root to a leaf, also in one row, nor both in `rows` and in
  `cols` of a part; siblings may repeat it (`report.duplicate`).
- Limits (`report.limits`): 4 parts; in a part 4 leaves (fields without others
  inside) in `rows` and 4 in `cols`, and 6 fields one inside another, those of `with`
  counted too, rows and columns together; 4 order members, 16 measures and, separately, 16 different
  aggregates with the components of formulas. The limits of a condition tree hold
  for all the filters that act in one place together: the shared ones, those of the
  part and of the fields on the way (`condition.limits`).
- At most 16 crossings in a report (`report.crossings`): in each part leaves of
  `rows` by leaves of `cols` (no fields count as one), summed over the parts.
  Each one reads the register again and costs time: over millions of movements a
  report near the limit ends in `command.timeout`, so keep them few. Over the limit remove a field
  that stands beside others, a branch of `cols` or a part, or make another variant.

## Period and document

Every report has the fields `period` and `recorder` (the document that wrote the
movements) without declaring them, so no field or measure may take their names
(`report.name-reserved`).

- A group by `period` needs `step`: `day`, `month`, `quarter` or `year`. Two
  steps are two groups. A value in a key is the first day of the step, also for
  an edge step that the period of the report cuts.
- A group by `recorder` splits by document. Documents stand in time (moment,
  kind, id), periods by date.
- In a row of a document with other fields (`{ "field": "recorder", "with": [{ "field": "client" }] }`)
  the balance is that of the client before and after the document. The place of a row is the
  earliest movement of the document with that client, so rows of one document may stand apart
  when its movements have different moments.
- A balance over time runs along the rows: `opening` of a period or a document
  is the balance before it, `closing` after it.
- A period without movements has a row only when a field that is not time stands
  inside it, before `recorder` (by month, then by product): while a balance
  is not zero.
  Otherwise (product, then by day; year, then by month; month, then by document)
  only periods with movements have rows. A day without a row had no movements,
  or they came to zero; its balance is the one of the row before it. With a
  filter by one document no period without movements has a row.
- In `cols` a period without movements has a column while a balance is not
  zero, also with no field inside it; a period after `recorder` in `cols` has
  one only with movements. A part that shows no balance, and a report
  filtered to one document, have no such columns.
- A row shows a balance only when the rows below it add up to it; fields of
  `cols` count as fields below too. A row of a document with other fields inside
  it, in any of the branches, has none (`notApplicable`), and with a filter by
  one document neither has such a row of a period: read the lower rows or the
  grand total. Put `recorder` or `period` innermost to see the balance on its
  row.

Balances by year, then by month:

```json
{
  "name": "byMonth",
  "period": { "from": "2025-01-01", "to": "2026-12-31" },
  "parts": [
    {
      "rows": [
        {
          "field": "period",
          "step": "year",
          "rows": [{ "field": "period", "step": "month" }]
        }
      ]
    }
  ],
  "measures": ["opening", "closing"],
  "filters": [
    { "where": { "attribute": "product", "op": "eq", "value": "<uuid>" } }
  ]
}
```

By month, then by document:

```json
{
  "name": "byDocument",
  "period": { "named": "thisQuarter" },
  "parts": [
    {
      "rows": [
        {
          "field": "period",
          "step": "month",
          "rows": [{ "field": "recorder" }]
        }
      ]
    }
  ],
  "measures": ["opening", "closing"],
  "filters": [
    { "where": { "attribute": "product", "op": "eq", "value": "<uuid>" } }
  ]
}
```

The filter on `product` is there because `onlyBy` still applies: `opening` and
`closing` of the file above have `"onlyBy": ["product"]`.

Two parts: goods down and months across, then goods with their warehouses and
their months side by side, in an order of its own. `opening` and `closing`
stand on the rows of a good; they are `notApplicable` on a total over several
goods (`onlyBy`):

```json
{
  "name": "monthsAcross",
  "period": { "named": "thisYear" },
  "parts": [
    {
      "rows": [{ "field": "product" }],
      "cols": [{ "field": "period", "step": "month" }]
    },
    {
      "title": { "en": "Goods by warehouse and by month" },
      "rows": [
        {
          "field": "product",
          "rows": [
            { "field": "warehouse" },
            { "field": "period", "step": "month" }
          ]
        }
      ],
      "order": [{ "by": "product", "direction": "desc" }]
    }
  ],
  "measures": ["opening", "closing"]
}
```

- A filter on `recorder` in a request is `{ "attribute": "<id of recorder>",
"op": "eq", "value": { "type": "Document.GoodsReceipt", "id": "<uuid>" } }`.
  With opening or closing balances (also inside a formula or an `order` member)
  it must be exactly one `eq` joined only by "and", in the filters of the variant or of
  a part, never of a field (`report.recorder-balance`). The balances are then those at that document:
  documents before it go into `opening`, later ones are left out.
- A report cannot name `recorder` when some document kind that writes the
  register is outside the runtime catalog (`report.recorder-unavailable`);
  declare the rights to write it.
- A document that the reader may not see is a `hiddenRef` in its own place in
  time.

## The look of a variant

Only the screen reads it: it does not change numbers, and requests and agents do
not get it.

```json
{
  "screen": ["warehouse"],
  "view": { "palette": "green", "layout": "columns", "total": "top" },
  "format": [
    {
      "when": { "attribute": "growth", "op": "lt", "value": "0" },
      "style": "red"
    }
  ]
}
```

- `screen`: fields whose filters stand among the quick settings, in this order;
  the period is always there. A field starts from the filter of the variant with
  one condition on it, otherwise empty; two such filters are `report.duplicate`.
- `view`: `palette` of the levels — `blue` (default), `mixed`, `green`, `warm`,
  `none`; `layout` of the groups of rows — `steps` (default) in one column, or
  `columns`; `total` — `bottom` (default) or `top`.
- `format`: one condition on a measure or a field, and a `style`: `red` and
  `green` colour the cell, `highlight` the row. A value of a measure is decimal
  text. The last rule that holds wins: those of the part stand after the shared ones,
  those of a field after both.
- `quickSettings` of the report, beside `variants`: `panel` (default) at the side,
  or `strip` above the sheet.

## On a card and on your own screen

Put the report on the form of the object it is about, in `presentation.form`:

```json
{
  "type": "report",
  "report": { "kind": "Report", "name": "StockFlow" },
  "field": "warehouse",
  "variant": "main"
}
```

- It is a tab of a saved record, for a person who may `use` the report. The numbers
  are of this record only: the filter by `field` goes with every request and cannot
  be taken off. The report forms itself when the tab is first opened.
- The value of `field` is a single `Ref` to the object of the form (`form.report-field-target`): of a
  field through a reference it is the attribute that counts, so `["product", "parent"]` fits the card of a product.
  `variant` is the one it opens with; without it, the default variant of the person,
  then the first; `title` names the tab.

A screen of your own takes the parts of `simetra/ui`; the standard page and the
card are made of the same:

```tsx
const screen = useReportScreen({
  report: "Report.StockFlow",
  instance: `warehouse ${id}`,
  fixed: [{ where: { attribute: FIELD_ID, op: "eq", value: id } }],
  auto: true,
})
return (
  <ReportFrame screen={screen} quick="strip" part>
    <ReportBar screen={screen}>
      <ReportMore screen={screen} />
    </ReportBar>
    <ReportBody>
      <ReportQuick screen={screen} />
      <ReportNumbers screen={screen} />
    </ReportBody>
  </ReportFrame>
)
```

- `instance` keeps the settings and the numbers apart: name the place and the record.
  `initial` is read once, for a new instance; another `fixed` is another report.
- `fixed` narrows what is shown; it is not a boundary of rights.
- Without `part` the frame needs a column of a known height around it.
- `fixedNote` says beside a fixed filter where it comes from.
- `ReportBar` has the variant, «Form» and «Settings…», which opens the settings window: a person changes the period, the fields of rows
  and columns, measures, filters, order, rules of look and palette. `ReportFrame` draws the window. What
  the person changes stays with the open report and never touches your declaration; `view`,
  `format` and `screen` of the variant are only where the person starts. A button of your
  own opens the same window with `screen.settings.open()`. `settingsPlace` of
  `useReportScreen` lets your route keep it open, so that «Back» closes the window; without
  it «Back» leaves the page.
- `ReportMore` is the «…» with the saved variants of the person.

## The menu of a number, and opening a report from code

A press on a number opens its menu: break down by a field, filter, order, group, format, open
the record, copy. Break down, filter, order and group open the same report again as a page
of its own, formed at once, so they need a page of the report made with `reportRoute`: a
report that stands only in a card has none of them. Nothing else is declared. Add items of
your own by the name of the report:

```ts
export const app = simetraApp(clientCatalog, {
  reportItems: {
    StockFlow: ({ keys, period }, { openReport }) => {
      const { product } = keys
      if (product?.type !== "ref") return []
      return [
        {
          id: "sales",
          label: "Sales of the product",
          onSelect: () =>
            openReport("Report.Sales", {
              filters: { product: product.key },
              period,
              form: true,
            }),
        },
      ]
    },
  },
})
```

- The items show on the page of the report, in a card and on a screen of your own. A name
  outside the catalog throws when the application starts (`shell.report-items-unknown`).
- The function runs when the menu opens, at once: return no item where it has no sense. The
  items stand first, so a double press on a number runs the first one. If the function or an
  `onSelect` throws, the menu of the platform stays, and the runtime log gets
  `form-handler-failed`.
- `keys` has the fields of the pressed cell by their names; the document is
  `recorder`. `hiddenRef` is a record the person may not read: do not open its card.
  `noAccess` has no key: the field takes a value of a record the person may not read.
- `useOpenReport()` of `simetra/ui` gives the same `openReport` to any component: `variant`,
  `period`, `filters` (a value, a list, or `null` for empty; a document is
  `{ type: "Document.Sale", id }`) and `form`. A value stands instead of the conditions the
  variant has by the field. An unknown name or a value of a wrong type throws a `TypeError`.
- The settings do not go into the address, so such a page cannot be sent as a link.

## Scope and rights

- `scope` is required in a project with scope kinds. Choose the scope kind when
  the workers of a tenant open the report, even over unscoped data; `"none"`
  leaves it to global roles only.
- The right is the action `use`, extent `any`:

```json
{
  "grant": {
    "objects": [{ "kind": "Report", "name": "StockFlow" }],
    "actions": ["use"],
    "extent": "any"
  }
}
```

- Add the grant to the role file by hand: `add` does not take `grants`.
- `use` gives no data. The same person also needs `read` of the register; rows
  are cut by its rights, and names of the targets by the rights of the targets.
  `grantAll` and `fullAccess` include `use`; `everyUser` cannot have it.
- The level of the role decides too: only roles of its scope kind open a scoped
  report, a global role does not, not even with `fullAccess`. An explicit grant
  there is `rights.grant-level`; `fullAccess` gives no warning.
- A scoped report covers the tenants where the person has both `use` and
  `read`; a filter by another tenant is refused.

## The request and the answer

`settings` is a variant without its name, titles (those of parts too) and look,
where every reference is the `id` of a field or a measure, and `variant` is the
`id` of the variant it started from (required):

```json
{
  "variant": "<variant id>",
  "period": { "from": "2026-01-01", "to": null },
  "parts": [
    {
      "rows": [
        {
          "field": "<outer field id>",
          "rows": [{ "field": "<inner field id>" }]
        }
      ]
    }
  ],
  "measures": ["<measure id>"],
  "filters": [
    { "where": { "attribute": "<field id>", "op": "eq", "value": "<uuid>" } }
  ],
  "order": [{ "by": "<measure id>", "direction": "desc" }]
}
```

- `field`, `attribute` and `by` take the `id` of a declared field, `<report id>#period`,
  `<report id>#recorder` or a path `<dimension id>/<attribute id>/…` of up to 6 ids;
  a standard attribute is `<object id>#<name>`, for example `#parent`. Every id but
  the last names a reference to one kind of object, and the first is a dimension of
  the register, not the scope. A metadata file takes no such path: declare a field
  with `from`.
- The path of a declared field is that field: `applied` and the keys name it by its
  `id`, and both names in one branch are a repeat.
- Server code: `runtime.report(session, { report, variant })` for a declared
  variant as it is, or `{ report, settings }`; `report` and `variant` are ids.
- The browser sends the data request
  `{ "type": "report", "report": "<id>", "readHash": "…", "settings": { … } }`,
  always with full settings. `readHash` is that of the report in the client
  catalog; another hash is `command.stale-client`, and so is a path with a step the
  server catalog does not know.
- An agent of the application calls the tool `describe` with
  `{ "report": { "kind": "Report", "name": "StockFlow" } }`: it lists the ids and
  the ready `settings` of every variant, the dimensions a path begins with (`roots`)
  and the rule of a path (`path`); `describe` of an object gives the `id` of its
  attributes for the next steps. Then the tool `report` with
  `{ "report": { "kind": "Report", "name": "StockFlow" }, "settings": { … } }`.
- `parts` go as in the settings, each with `columns` and `rows`. A row is
  `{ "node", "key", "cells" }`. `node` is the place of its field in the tree of
  `rows`: `[0, 1]` is the second field inside the first one, `[]` the grand
  total. `key` holds the values from the root down to that field: for every node on the way the
  value of `field`, then of each of its `with`. So the depth of a row is the length of `node`, never
  that of `key`: a row is inside the nearest row above it with a shorter `node`. `rows` is the
  tree laid flat: the grand total first, under a row all rows of the first field
  inside it, then of the second. The same `key` under two fields side by side is
  two rows. `cells[i]` belongs to `columns[i]`. A number is final decimal text:
  do not add or round it.
- A column is `{ "id", "node", "measure", "path" }`, `node` and `path` being the
  same by `cols`. In a part without `cols` there is one column per measure, `id`
  is the measure and `path` is empty. With `cols` there is a column for every key
  of the columns and every measure, `id` is `c0`, `c1`, …: an empty `path` is the
  total of the row. A cell is where the row meets the column.
- A row where every resource of the register, shown or not, has zero movements
  and, in a report that shows a balance, zero balance is left out. So a row of
  zeros can appear (received 5, spent 5), and a balance measure, also one used
  only by `order` or a formula, adds the rows of products that have a balance
  and no movements (for periods see "Period and document"). In a register of
  turnovers sold 5 and returned 5 come to a turnover of zero: there is no row,
  although there were movements.
- `key` and `path` are lists of values alone: the field and the step are those of
  `node`. `reportKeyParts(nodes, node, values)` of `simetra/model` puts them
  together as `{ "field", "step"?, "beside"?, "value" }` (`beside` are all the fields of a row of
  several), `nodes` being `rows` or `cols` of
  that part in `applied.settings`. A value is one of:
  `{ "type": "value", "value": "10" }` (a boolean is `true` or `false`; an enumeration gives the name of its
  value, the same for every reader); `{ "type": "empty" }`;
  `{ "type": "ref", "ref": { "kind", "name" }, "id", "presentation", "date" }`;
  `{ "type": "hiddenRef", "ref", "id" }`; `{ "type": "noAccess" }`. `presentation` is `null` when the target
  has no name; `date` is there only for a document called by its number, `ref` is `null` when the scope root is a table outside the
  metadata. `hiddenRef` is a row the reader may not see. Its name
  is not given; its numbers and the totals are right, and every hidden row stays
  a row of its own. `noAccess` is a field through a reference over such rows: the value
  is not told, and all of them are one row, apart from `empty`.
- `missing` instead of a value: `none` — a row and a column with no movements
  and, for a balance, a balance of zero; `undefined` — division by zero;
  `notApplicable` — a level outside `onlyBy`: group by its fields or by
  ones they go on from, or filter to one value; or a balance of a row whose lower rows do not add
  up to it (see "Period and document"), also of a column beside a document that
  did not touch it, or of a filtered document
  without movements in the period. Zero is always a real number.
- A value of `period` is the first day of its step; the value of `recorder` is a
  `ref` or a `hiddenRef`.
- `applied` holds the settings, the resolved period, the covered tenants and the
  time the numbers were formed. `scopes: []` means the source was not narrowed
  by tenant, not that there were none.

## Refusals

| Refusal                                          | Meaning and fix                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command.forbidden`, `object` is the report      | no `use`, or a filter, one of a field too, names a tenant without it: grant `use`                                                                                                                                                                                                                                                                                                                                                        |
| `command.forbidden`, `object` is the register    | no `read` of the register: grant `read`                                                                                                                                                                                                                                                                                                                                                                                                  |
| `command.invalid` with `path`                    | a field, measure, variant or operator outside the declaration                                                                                                                                                                                                                                                                                                                                                                            |
| `command.invalid`, `report-path`                 | a path leads to no field: an unknown id, a start that is no dimension, a step from an attribute that does not refer to one kind of object, or an end that cannot be grouped by. Build it again from the ids                                                                                                                                                                                                                              |
| `command.invalid`, `report-same-field`           | a declared field stands beside its own path: remove one of the two                                                                                                                                                                                                                                                                                                                                                                       |
| `command.invalid`, `report-pair-field`           | `period` shares a row with other fields, or `recorder` stands in `with`: give `period` a node of its own, write `recorder` as `field`                                                                                                                                                                                                                                                                                                    |
| `command.invalid`, `report-computed-fields`      | more than 4 different fields that code computes: remove the one at `path`, or repeat one already named                                                                                                                                                                                                                                                                                                                                   |
| `command.invalid`, `report-computed-objects`     | such a field has over 5 000 objects: filter the report or the part by its object or by an attribute of it, or remove the field. A filter by the field itself, one of a field in the tree or a shorter period does not help                                                                                                                                                                                                               |
| `command.invalid`, `report-computed-host`        | this host does not run the code of the application (`objectModules: "none"`): form the report in the application, or remove the field                                                                                                                                                                                                                                                                                                    |
| `command.internal`, `report-computed-failed`     | the function of the field at `path` failed: the cause is in the technical journal, `runtime.hook-error` with the id of the report                                                                                                                                                                                                                                                                                                        |
| `command.invalid`, `report-recorder-balance`     | a balance with a filter on `recorder` that is not one `eq`, or stands in `filters` of a field: change the filter, move it to the part, or remove the balance measures                                                                                                                                                                                                                                                                    |
| `command.invalid`, `report-columns-measure`      | a field of `cols` is filtered or ordered by a measure: name a field there, or move the field to `rows`                                                                                                                                                                                                                                                                                                                                   |
| `command.invalid`, `report-filter-mixed`         | one filter names a field and a measure: split it into two members of `filters`                                                                                                                                                                                                                                                                                                                                                           |
| `command.invalid`, `report-blocks-balance`       | a balance by periods of rows across several branches of columns: keep one branch in `cols`, or remove the balance measures and those computed from them from `measures`, `order` and `filters`                                                                                                                                                                                                                                           |
| `command.invalid`, `report-crossings`            | more than 16 crossings in all parts together: remove a field beside others, a branch of `cols` or a part                                                                                                                                                                                                                                                                                                                                 |
| `command.invalid`, `report-recorder-unavailable` | a document kind is outside the catalog: remove `recorder`                                                                                                                                                                                                                                                                                                                                                                                |
| `command.invalid`, `too-many-groups`             | `path` ends in `rows`: the data gives over 10 000 pairs of a row and a column (in a list, rows) with the totals, all parts together; in `cols`: a part has over 100 columns; in the part: the cells (rows by columns) of the parts up to this one are over 100 000. Shorten the period, filter by a field (a filter by a measure works after this limit), remove a field of the tree, take a longer step, for cells also remove measures |
| `command.invalid`, `response-too-large`          | the answer does not fit the response limit: the same fix                                                                                                                                                                                                                                                                                                                                                                                 |
| `catalog.result-too-large`                       | the same limit of an agent tool, much lower: the same fix                                                                                                                                                                                                                                                                                                                                                                                |
| `command.timeout`                                | the time of a read ran out for the whole report: narrow the period or the filters, remove a part, a branch of `cols` or a field beside others                                                                                                                                                                                                                                                                                            |

A result is whole or refused, never cut.
