import type { CatalogForm, CatalogFormElement } from "simetra/model"
import { formLayout, type FormLayout, type FormNode } from "simetra/ui/model"
import { expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"

// Що й де намалює картка. Поля a, b, c; секції goods (колонки x, y) і notes.
// `c` показує не кожна картка: новий запис поля без права вставки не має.
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const attribute = (name: string, n: number) =>
  catalogEntryAttribute({ name, column: name, id: uuid(n) })
const entry = catalogEntry({
  attributes: [attribute("a", 1), attribute("b", 2), attribute("c", 3)],
  tabularSections: [
    catalogEntrySection({
      id: uuid(10),
      name: "goods",
      attributes: [attribute("x", 11), attribute("y", 12)],
    }),
    catalogEntrySection({ id: uuid(20), name: "notes" }),
  ],
})

const own = { movable: true }
const field = (n: number): CatalogFormElement => ({
  type: "field",
  attribute: uuid(n),
  ...own,
})
const [a, b, c] = [field(1), field(2), field(3)]
const table = (section: number, ...columns: number[]): CatalogFormElement => ({
  type: "table",
  section: uuid(section),
  children: columns.map((n) => ({
    type: "column",
    attribute: uuid(n),
    ...own,
  })),
  ...own,
})
const group = (id: number, ...children: CatalogFormElement[]) =>
  ({ type: "group", id: uuid(id), children, ...own }) as const
const titled = (id: number, en: string, ...children: CatalogFormElement[]) => ({
  ...group(id, ...children),
  title: { en },
})
const tabs = (...children: [number, string, ...CatalogFormElement[]][]) =>
  ({
    type: "tabs",
    id: uuid(90),
    children: children.map(([id, en, ...inside]) => ({
      type: "tab" as const,
      id: uuid(id),
      title: { en },
      children: inside,
      ...own,
    })),
    ...own,
  }) as const
const text = (id: number): CatalogFormElement => ({
  type: "text",
  id: uuid(id),
  text: { en: "Note" },
  ...own,
})
const related = (id: number): CatalogFormElement => ({
  type: "relatedList",
  id: uuid(id),
  object: uuid(99),
  attribute: uuid(98),
  ...own,
})
const slot: CatalogFormElement = {
  type: "slot",
  id: uuid(97),
  key: "aside",
  ...own,
}

// Коротко: поле — ім'я, таблиця — [ім'я:колонки], група — (назва: вміст).
const say = (node: FormNode): string => {
  switch (node.type) {
    case "fields":
      return node.names.join(" ")
    case "table":
      return `[${node.section}:${node.columns?.join(",") ?? "*"}]`
    case "text":
      return `"${node.text.en}"`
    case "group":
      return `(${node.title?.en ?? ""}: ${node.nodes.map(say).join(" ")})`
  }
}
const said = ({ main, tabs }: FormLayout) => ({
  main: main.map(say).join(" "),
  tabs: tabs.map(
    ({ name, nodes }) =>
      `${name.section ?? name.title.en} = ${nodes.map(say).join(" ")}`
  ),
})

const goods = table(10)
const notes = table(20)
type Case = [
  string,
  Pick<CatalogForm, "arrangement" | "elements"> & { threshold?: number },
  { main: string; tabs: string[] },
]

it.each<Case>([
  [
    "порядок і групи — з форми, а не з каталогу",
    { arrangement: "auto", elements: [b, group(30, c, a)] },
    { main: "b (: c a)", tabs: [] },
  ],
  [
    "auto до порога — підряд",
    { arrangement: "auto", threshold: 2, elements: [a, goods, notes] },
    { main: "a [goods:*] [notes:*]", tabs: [] },
  ],
  [
    "auto понад поріг — таблиці вкладками",
    { arrangement: "auto", threshold: 1, elements: [a, goods, notes] },
    { main: "a", tabs: ["goods = [goods:*]", "notes = [notes:*]"] },
  ],
  [
    "група лише з полів розділом не рахується",
    { arrangement: "auto", threshold: 1, elements: [group(30, a), goods] },
    { main: "(: a) [goods:*]", tabs: [] },
  ],
  [
    "чого картка ще не малює, порога не рухає",
    {
      arrangement: "auto",
      threshold: 1,
      elements: [a, goods, related(40), related(41), slot],
    },
    { main: "a [goods:*]", tabs: [] },
  ],
  [
    "tabs — кожна таблиця вкладкою",
    { arrangement: "tabs", elements: [a, goods] },
    { main: "a", tabs: ["goods = [goods:*]"] },
  ],
  [
    "column малюється вкладками",
    { arrangement: "column", elements: [a, goods] },
    { main: "a", tabs: ["goods = [goods:*]"] },
  ],
  [
    "stream порога не питає",
    { arrangement: "stream", threshold: 1, elements: [a, goods, notes] },
    { main: "a [goods:*] [notes:*]", tabs: [] },
  ],
  [
    "оголошена вкладка — вкладка і в stream",
    {
      arrangement: "stream",
      elements: [a, goods, tabs([91, "More", b, notes])],
    },
    { main: "a [goods:*]", tabs: ["More = b [notes:*]"] },
  ],
  [
    "вкладені вкладки — розділи підряд",
    {
      arrangement: "tabs",
      elements: [
        a,
        tabs([91, "More", tabs([92, "One", b], [93, "Two", goods])]),
      ],
    },
    { main: "a", tabs: ["More = (One: b) (Two: [goods:*])"] },
  ],
  [
    "розділ без назви лишається в основному",
    { arrangement: "tabs", elements: [text(50), group(30, a, goods), notes] },
    { main: '"Note" (: a [goods:*])', tabs: ["notes = [notes:*]"] },
  ],
  [
    "група полів із назвою — заголовок, а не вкладка",
    { arrangement: "tabs", elements: [a, titled(30, "Extra", b)] },
    { main: "a (Extra: b)", tabs: [] },
  ],
  [
    "незбудоване не робить групу полів вкладкою",
    {
      arrangement: "tabs",
      elements: [a, titled(30, "Extra", b, related(40))],
    },
    { main: "a (Extra: b)", tabs: [] },
  ],
  [
    "група з назвою й таблицею — вкладка",
    { arrangement: "tabs", elements: [a, titled(30, "Extra", b, goods)] },
    { main: "a", tabs: ["Extra = b [goods:*]"] },
  ],
  [
    "колонки таблиці — з форми, у її порядку",
    { arrangement: "stream", elements: [table(10, 12, 11)] },
    { main: "[goods:y,x]", tabs: [] },
  ],
  [
    "вкладки лише з незбудованим немає",
    {
      arrangement: "tabs",
      elements: [a, tabs([91, "Orders", related(40)], [92, "More", b])],
    },
    { main: "a", tabs: ["More = b"] },
  ],
])("%s", (_, { threshold = 4, ...form }, expected) => {
  expect(said(formLayout(entry, { threshold, ...form }, () => true))).toEqual(
    expected
  )
})

it("сховане поле не лишає порожньої групи й вкладки", () => {
  const form = {
    arrangement: "tabs",
    threshold: 4,
    elements: [a, group(30, c), tabs([91, "More", c], [92, "Rest", b, c])],
  } as const
  const without = formLayout(
    entry,
    { ...form, elements: [...form.elements] },
    (name) => name !== "c"
  )
  expect(said(without)).toEqual({ main: "a", tabs: ["Rest = b"] })
})

it("смуга полів має той самий ключ, хоч частину їх сховано", () => {
  const form = {
    arrangement: "stream",
    threshold: 4,
    elements: [c, text(50), a, group(30, c), b],
  } as const
  const runs = (shows: (name: string) => boolean) =>
    formLayout(entry, { ...form, elements: [...form.elements] }, shows)
      .main.filter((node) => node.type === "fields")
      .map(({ id, names }) => `${id}: ${names.join(" ")}`)
  expect(runs((name) => name !== "c")).toEqual(["2: a", "4: b"])
  expect(runs(() => true)).toEqual(["0: c", "2: a", "4: b"])
})

it("без форми — поля й таблиці в порядку каталогу", () => {
  expect(said(formLayout(entry, undefined, (name) => name !== "b"))).toEqual({
    main: "a c [goods:*] [notes:*]",
    tabs: [],
  })
})
