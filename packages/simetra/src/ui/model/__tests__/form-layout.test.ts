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
const related = (id: number, object = 99): CatalogFormElement => ({
  type: "relatedList",
  id: uuid(id),
  object: uuid(object),
  attribute: uuid(98),
  ...own,
})
const slot: CatalogFormElement = {
  type: "slot",
  id: uuid(97),
  key: "aside",
  ...own,
}

// Коротко: поле — ім'я, таблиця — [ім'я:колонки], група — (назва: вміст),
// пов'язаний список — <номер>.
const say = (node: FormNode): string => {
  switch (node.type) {
    case "fields":
      return node.names.join(" ")
    case "table":
      return `[${node.section}:${node.columns?.join(",") ?? "*"}]`
    case "text":
      return `"${node.text.en}"`
    case "relatedList":
    case "report":
      return `<${Number(node.id.slice(-12))}>`
    case "group":
      return `(${node.title?.en ?? ""}: ${node.nodes.map(say).join(" ")})`
  }
}
const said = ({ main, tabs }: FormLayout) => ({
  main: main.map(say).join(" "),
  tabs: tabs.map(
    ({ name, nodes }) =>
      `${"title" in name ? name.title.en : "section" in name ? name.section : "report" in name ? `report ${Number(name.report.slice(-12))}` : `${name.among ? "among " : ""}${say(name.list)}`} = ${nodes.map(say).join(" ")}`
  ),
})

const goods = table(10)
const notes = table(20)
const ALL = () => true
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
      elements: [a, goods, slot, slot],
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
      elements: [a, titled(30, "Extra", b, slot)],
    },
    { main: "a (Extra: b)", tabs: [] },
  ],
  [
    "список — вкладка на своєму місці, а порога не рухає",
    {
      arrangement: "auto",
      threshold: 1,
      elements: [a, related(40), goods, related(41, 89), b],
    },
    { main: "a [goods:*] b", tabs: ["<40> = <40>", "<41> = <41>"] },
  ],
  [
    "список — вкладка і в stream, а полів навколо не ділить",
    { arrangement: "stream", elements: [a, related(40), b, goods] },
    { main: "a b [goods:*]", tabs: ["<40> = <40>"] },
  ],
  [
    "список із групи — теж вкладка, а група полів лишається заголовком",
    {
      arrangement: "tabs",
      elements: [
        titled(30, "Extra", b, related(40)),
        group(31, related(41, 89)),
      ],
    },
    { main: "(Extra: b)", tabs: ["<40> = <40>", "<41> = <41>"] },
  ],
  [
    "список на оголошеній вкладці стоїть там, де його поставили",
    {
      arrangement: "auto",
      elements: [a, tabs([91, "Orders", b, group(30, related(40)), c])],
    },
    { main: "a", tabs: ["Orders = b (: <40>) c"] },
  ],
  [
    "дві вкладки одного об'єкта називають і посилання",
    {
      arrangement: "auto",
      elements: [a, related(40), related(41), related(42, 89)],
    },
    {
      main: "a",
      tabs: ["among <40> = <40>", "among <41> = <41>", "<42> = <42>"],
    },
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
      elements: [a, tabs([91, "Orders", slot], [92, "More", b])],
    },
    { main: "a", tabs: ["More = b"] },
  ],
])("%s", (_, { threshold = 4, ...form }, expected) => {
  expect(said(formLayout(entry, { threshold, ...form }, ALL, ALL))).toEqual(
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
    (name) => name !== "c",
    ALL
  )
  expect(said(without)).toEqual({ main: "a", tabs: ["Rest = b"] })
})

it("сховане: списку немає ні вкладкою, ні на чужій, а смуги полів ті самі", () => {
  const form = {
    arrangement: "auto" as const,
    threshold: 4,
    elements: [
      a,
      related(40),
      related(41),
      tabs([91, "Both", b, related(42), c], [92, "Lists", related(43)]),
    ],
  }
  const layout = (lists: () => boolean) =>
    formLayout(entry, form, () => true, lists)
  expect(said(layout(() => false))).toEqual({ main: "a", tabs: ["Both = b c"] })
  const runs = (lists: () => boolean) =>
    layout(lists)
      .tabs.find(({ id }) => id === uuid(91))!
      .nodes.flatMap((node) => (node.type === "fields" ? [node.id] : []))
  expect(runs(() => false)).toEqual(runs(ALL))
  // Лишився один із двох списків об'єкта: уточнювати назву нема від чого.
  const one = formLayout(
    entry,
    {
      ...form,
      elements: [
        a,
        related(40),
        { ...related(41), attribute: uuid(3) } as CatalogFormElement,
      ],
    },
    ALL,
    (element) => element.type === "relatedList" && element.attribute === uuid(3)
  )
  expect(said(one).tabs).toEqual(["<41> = <41>"])
})

it("звіт — вкладка, як пов'язаний список: зі своєю назвою чи назвою звіту", () => {
  const report = (id: number, title?: string): CatalogFormElement => ({
    ...{ type: "report", id: uuid(id), report: uuid(70), field: uuid(71) },
    ...(title === undefined ? {} : { title: { en: title } }),
    ...own,
  })
  const form = {
    arrangement: "stream",
    threshold: 4,
    elements: [a, report(60), group(30, b, report(61, "Mine"))],
  } as const
  const elements = [
    ...form.elements,
    tabs([91, "Both", c, report(62)], [92, "Numbers", report(63)]),
  ]
  const layout = (has: () => boolean, folder = false) =>
    said(formLayout(entry, { ...form, elements }, () => true, has, folder)).tabs
  expect(layout(ALL)).toEqual([
    "report 70 = <60>",
    "Mine = <61>",
    "Both = c <62>",
    "Numbers = <63>",
  ])
  expect(layout(() => false)).toEqual(["Both = c"])
  // За ключем групи чисел не буває: порожній звіт читався б як «продажів немає».
  expect(layout(ALL, true)).toEqual([])
})

it("смуга полів має той самий ключ, хоч частину їх сховано", () => {
  const form = {
    arrangement: "stream",
    threshold: 4,
    elements: [c, text(50), a, group(30, c), b],
  } as const
  const runs = (shows: (name: string) => boolean) =>
    formLayout(entry, { ...form, elements: [...form.elements] }, shows, ALL)
      .main.filter((node) => node.type === "fields")
      .map(({ id, names }) => `${id}: ${names.join(" ")}`)
  expect(runs((name) => name !== "c")).toEqual(["2: a", "4: b"])
  expect(runs(() => true)).toEqual(["0: c", "2: a", "4: b"])
})

it("без форми — поля й таблиці в порядку каталогу", () => {
  expect(
    said(formLayout(entry, undefined, (name) => name !== "b", ALL))
  ).toEqual({
    main: "a c [goods:*] [notes:*]",
    tabs: [],
  })
})

it("поля й колонки лише для читання названо поруч із рештою, і в групі теж", () => {
  const readOnly = true
  const lines = { type: "table", section: uuid(10), ...own } as const
  const closed = (type: "field" | "column", n: number) => ({
    ...{ type, attribute: uuid(n), readOnly, ...own },
  })
  const elements = [
    closed("field", 1),
    b,
    closed("field", 3),
    {
      ...lines,
      children: [
        closed("column", 12),
        { type: "column", attribute: uuid(11), ...own },
      ],
    },
    notes,
  ] as CatalogFormElement[]
  // `c` ця картка не має: серед закритих його теж немає.
  const { main } = formLayout(
    entry,
    { arrangement: "stream", threshold: 4, elements },
    (name) => name !== "c",
    ALL
  )
  expect(main).toEqual([
    { type: "fields", id: "0", names: ["a", "b"], readOnly: ["a"] },
    { type: "table", section: "goods", columns: ["y", "x"], readOnly: ["y"] },
    { type: "table", section: "notes" },
  ])

  const id = `${entry.id}#parent`
  const parent = catalogEntryAttribute({ name: "parent", column: "parent", id })
  const folder = formLayout(
    { ...entry, attributes: [parent] },
    {
      ...{ arrangement: "stream", threshold: 4 },
      elements: [{ type: "field", attribute: id, readOnly: true, ...own }],
    },
    ALL,
    ALL,
    true
  )
  expect(folder.main).toEqual([
    { type: "fields", id: "0", names: ["parent"], readOnly: ["parent"] },
  ])
})

it("a folder has the standard fields alone, in the order of the form and in one run", () => {
  const standard = (name: string) =>
    catalogEntryAttribute({
      ...{ name, column: name, id: `${entry.id}#${name}` },
    })
  const mixed = {
    ...entry,
    attributes: [...entry.attributes, standard("code"), standard("parent")],
  }
  const of = (name: string): CatalogFormElement => ({
    ...{ type: "field", attribute: `${entry.id}#${name}`, ...own },
  })
  const form = {
    arrangement: "tabs",
    threshold: 4,
    elements: [
      a,
      titled(30, "Main", of("parent"), b, text(50)),
      tabs([31, "More", of("code"), goods, related(40)]),
      notes,
      related(41),
    ],
  } as const
  const folder = (declared: typeof form | undefined, shows = ALL) =>
    said(
      formLayout(
        mixed,
        declared && { ...declared, elements: [...declared.elements] },
        shows,
        ALL,
        true
      )
    )
  expect(folder(form)).toEqual({ main: "parent code", tabs: [] })
  expect(folder(undefined)).toEqual({ main: "code parent", tabs: [] })
})
