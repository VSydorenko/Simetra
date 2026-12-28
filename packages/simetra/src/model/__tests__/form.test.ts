import { describe, expect, it } from "vitest"
import {
  FORM_DEPTH_MAX,
  FORM_ELEMENT_TYPES,
  FORM_ELEMENTS_MAX,
  FORM_NESTING,
  FORM_ROOT_CHILDREN,
  formSchema,
} from "../schemas/form"

const ID = "3f0c2a7e-1b2d-4c3e-9f4a-5b6c7d8e9f01"
const title = { uk: "Вкладка" }

// Мінімальний елемент кожного типу; діти задає виклик.
const make = (type: string, children: unknown[] = []): unknown => {
  switch (type) {
    case "group":
      return { type, children }
    case "tabs":
      return { type, children }
    case "tab":
      return { type, title, children }
    case "field":
      return { type, attribute: "name" }
    case "table":
      return { type, section: "lines", children }
    case "column":
      return { type, attribute: "qty" }
    case "relatedList":
      return {
        type,
        object: { kind: "Document", name: "Order" },
        attribute: "client",
      }
    case "report":
      return {
        ...{ type, field: "client", variant: "byProduct" },
        report: { kind: "Report", name: "Sales" },
      }
    case "slot":
      return { type, key: "sidebar" }
    case "component":
      return { type, component: "Chart", params: { n: 1, s: "x", b: true } }
    default:
      return { type, text: { uk: "Текст" } }
  }
}

// `tab` стоїть лише в `tabs`: щоб випробувати його, обгортаємо.
const inRoot = (type: string, children: unknown[]): unknown =>
  type === "tab" ? make("tabs", [make(type, children)]) : make(type, children)

const parse = (elements: unknown, extra: object = {}) =>
  formSchema.safeParse({ elements, ...extra })
const issues = (elements: unknown, extra: object = {}) => {
  const r = parse(elements, extra)
  return r.success ? [] : r.error.issues
}
const nest = (depth: number): unknown[] =>
  depth === 1 ? [] : [make("group", nest(depth - 1))]

describe("form nesting table", () => {
  it("is exhaustive over element types", () => {
    expect(Object.keys(FORM_NESTING).sort()).toEqual(
      [...FORM_ELEMENT_TYPES].sort()
    )
  })

  // Таблиця спеки §5.1 дослівно: тести нижче виводяться з неї, тож без цього
  // зміна самої таблиці лишилася б непоміченою.
  it("matches the spec table", () => {
    const anyContent = [
      "group",
      "tabs",
      "field",
      "table",
      "relatedList",
      "report",
      "slot",
      "component",
      "text",
    ]
    expect(FORM_NESTING).toEqual({
      group: anyContent,
      tab: anyContent,
      tabs: ["tab"],
      table: ["column"],
      field: [],
      column: [],
      relatedList: [],
      report: [],
      slot: [],
      component: [],
      text: [],
    })
    expect(FORM_ROOT_CHILDREN).toEqual(anyContent)
  })

  // Позитив: кожна дозволена пара «батько → дитина» з таблиці.
  const containers = FORM_ELEMENT_TYPES.filter(
    (type) => FORM_NESTING[type].length > 0
  )
  const pairs = containers.flatMap((parent) =>
    FORM_NESTING[parent].map((child) => [parent, child] as const)
  )
  it.each(pairs)("accepts %s containing %s", (parent, child) => {
    expect(issues([inRoot(parent, [make(child)])])).toEqual([])
  })

  it("accepts every root child and a root of nothing", () => {
    for (const type of FORM_ROOT_CHILDREN) {
      const el = make(
        type,
        type === "tabs"
          ? [make("tab")]
          : type === "table"
            ? [make("column")]
            : []
      )
      expect(issues([el])).toEqual([])
    }
    expect(issues([])).toEqual([])
  })

  // Негатив: кожна заборонена пара, зокрема корінь.
  // Лист не має ключа `children` взагалі: дитину йому дає лише невідомий ключ.
  const forbidden = containers.flatMap((parent) =>
    FORM_ELEMENT_TYPES.filter(
      (child) => !(FORM_NESTING[parent] as readonly string[]).includes(child)
    ).map((child) => [parent, child] as const)
  )
  it.each(forbidden)("rejects %s containing %s", (parent, child) => {
    const [issue] = issues([inRoot(parent, [make(child)])])
    expect(issue).toMatchObject({
      code: "custom",
      params: { rule: "form.nesting", parent },
    })
  })

  it.each(["tab", "column"])("rejects %s at the root", (type) => {
    expect(issues([make(type)])[0]).toMatchObject({
      params: { rule: "form.nesting", parent: "root" },
    })
  })

  // Текст називає батька й дозволені типи дітей.
  it("names the parent and the allowed children", () => {
    const [tabInTab] = issues([make("tabs", [make("tab", [make("tab")])])])
    expect(tabInTab).toMatchObject({
      path: ["elements", 0, "children", 0, "children", 0, "type"],
      params: { rule: "form.nesting", parent: "tab" },
    })
    const expected = (tabInTab as { params?: { expected?: string } }).params
      ?.expected
    expect(expected).toContain("group")
    expect(expected).not.toContain("column")
    const [columnInGroup] = issues([make("group", [make("column")])])
    expect(columnInGroup).toMatchObject({
      params: { rule: "form.nesting", parent: "group" },
      message: "column is not allowed inside group",
    })
  })
})

describe("form nesting pre-check", () => {
  it("names the child type and skips a missing or non-string type", () => {
    const [bad] = issues([make("group", [make("column")])])
    expect((bad as { params?: { child?: string } }).params?.child).toBe(
      "column"
    )
    for (const child of [{ attribute: "a" }, { type: 5 }, "field"]) {
      const found = issues([make("group", [child])])
      expect(found).not.toEqual([])
      expect(
        found.some(
          (i) => i.code === "custom" && i.params?.rule === "form.nesting"
        )
      ).toBe(false)
    }
  })
})

describe("form elements", () => {
  it("accepts a form with every element type", () => {
    const form = [
      make("group", [
        make("tabs", [make("tab", [make("field"), make("text")])]),
        make("table", [make("column")]),
        make("relatedList"),
        make("slot"),
        make("component"),
      ]),
    ]
    expect(issues(form)).toEqual([])
  })

  it("applies the defaults", () => {
    const r = formSchema.parse({ elements: [make("field")] })
    expect(r).toMatchObject({
      arrangement: "auto",
      threshold: 4,
      customizable: true,
      elements: [{ type: "field", movable: true }],
    })
  })

  it("accepts explicit properties and visibleWhen", () => {
    const r = formSchema.parse({
      arrangement: "tabs",
      threshold: 6,
      customizable: false,
      elements: [
        {
          ...(make("field") as object),
          movable: false,
          pinned: true,
          visibleWhen: { attribute: "kind", op: "eq", value: "x" },
        },
      ],
    })
    expect(r.arrangement).toBe("tabs")
    expect(r.customizable).toBe(false)
    expect(r.elements[0]).toMatchObject({ movable: false, pinned: true })
  })

  it("takes readOnly on a field and a column alone", () => {
    const inside = (type: string, child: unknown) =>
      type === "column"
        ? make("table", [child])
        : type === "tab"
          ? make("tabs", [child])
          : child
    const taking = FORM_ELEMENT_TYPES.filter(
      (type) =>
        issues([inside(type, { ...(make(type) as object), readOnly: true })])
          .length === 0
    )
    expect(taking).toEqual(["field", "column"])
  })

  it("rejects a bad arrangement and a non-positive threshold", () => {
    expect(issues([], { arrangement: "grid" })).not.toEqual([])
    expect(issues([], { threshold: 0 })).not.toEqual([])
  })

  it("lets ids on identified elements and refuses them on model elements", () => {
    for (const type of [
      "group",
      "tabs",
      "tab",
      "relatedList",
      "report",
      "slot",
      "component",
      "text",
    ]) {
      const el = {
        ...(make(type, type === "tabs" ? [make("tab")] : []) as object),
        id: ID,
      }
      expect(issues([type === "tab" ? make("tabs", [el]) : el]), type).toEqual(
        []
      )
    }
    for (const type of ["field", "table", "column"]) {
      const holder =
        type === "column"
          ? make("table", [{ ...(make(type) as object), id: ID }])
          : { ...(make(type) as object), id: ID }
      const unknownKey = issues([holder]).find(
        (i) => i.code === "unrecognized_keys"
      )
      expect(unknownKey, type).toMatchObject({ keys: ["id"] })
    }
    expect(
      issues([{ ...(make("text") as object), id: "not-a-uuid" }])
    ).not.toEqual([])
  })

  it("rejects visibleWhen with code in it", () => {
    expect(
      issues([{ ...(make("field") as object), visibleWhen: { expr: "a>1" } }])
    ).not.toEqual([])
  })
})

// Ні сирого HTML, ні вбудованої сторінки.
describe("form element types", () => {
  const banned = ["html", "iframe", "page", "embed", "spacer"]
  const parents: [string, (child: unknown) => unknown][] = [
    ["root", (c) => c],
    ["group", (c) => make("group", [c])],
    ["tabs", (c) => make("tabs", [c])],
    ["tab", (c) => make("tabs", [make("tab", [c])])],
    ["table", (c) => make("table", [c])],
  ]
  for (const [position, wrap] of parents) {
    it.each(banned)(`rejects ${"%s"} under ${position}`, (type) => {
      const found = issues([wrap({ type, html: "<b>x</b>", src: "https://x" })])
      expect(found).not.toEqual([])
      expect(
        found.some(
          (i) => i.code === "custom" && i.params?.rule === "form.nesting"
        )
      ).toBe(true)
    })
  }

  it("text accepts only LocalizedString", () => {
    expect(issues([{ type: "text", text: "plain" }])).not.toEqual([])
    expect(issues([{ type: "text", text: "<b>x</b>" }])).not.toEqual([])
    expect(issues([{ type: "text", text: {} }])).not.toEqual([])
    expect(
      issues([{ type: "text", text: { uk: "x" }, html: "<b/>" }])
    ).not.toEqual([])
    expect(issues([{ type: "text", text: { uk: "x" } }])).toEqual([])
  })
})

// Невідомий ключ на будь-якій глибині — `unrecognized_keys` з шляхом, з
// якого стадія 1 будує вказівник `file.unknown-key` на сам ключ.
describe("unknown keys at depth", () => {
  const unknownKeys = (elements: unknown, extra: object = {}) =>
    issues(elements, extra).filter((i) => i.code === "unrecognized_keys")

  it("flags a key on an element nested in tab in tabs in group", () => {
    const deep = make("group", [
      make("tabs", [make("tab", [{ ...(make("field") as object), bogus: 1 }])]),
    ])
    expect(unknownKeys([deep])).toMatchObject([
      {
        keys: ["bogus"],
        path: ["elements", 0, "children", 0, "children", 0, "children", 0],
      },
    ])
  })

  it("flags a key on the form, on a leaf of visibleWhen, on a column", () => {
    expect(unknownKeys([], { bogus: 1 })).toMatchObject([
      { keys: ["bogus"], path: [] },
    ])
    const withLeaf = {
      ...(make("field") as object),
      visibleWhen: { attribute: "a", op: "eq", value: 1, bogus: 1 },
    }
    expect(unknownKeys([withLeaf])[0]).toMatchObject({ keys: ["bogus"] })
    expect(
      unknownKeys([
        make("table", [{ ...(make("column") as object), bogus: 1 }]),
      ])
    ).toMatchObject([{ keys: ["bogus"] }])
  })
})

// Ім'я компонента й ключ слота — ім'я коду, а не шлях, URL чи довільний
// рядок: його резолвить реєстр коду за іменем.
describe("code names in component and slot", () => {
  const paths = (elements: unknown) => issues(elements).map((i) => i.path)

  it.each(["../x", "a/b", "a.b", "https://x", "bad name"])(
    "rejects %j as a component name and as a slot key",
    (bad) => {
      expect(
        paths([{ ...(make("component") as object), component: bad }])
      ).toContainEqual(["elements", 0, "component"])
      expect(paths([{ ...(make("slot") as object), key: bad }])).toContainEqual(
        ["elements", 0, "key"]
      )
    }
  )
})

describe("form limits", () => {
  it("accepts the maximum depth and element count", () => {
    expect(issues(nest(FORM_DEPTH_MAX + 1))).toEqual([])
    const flat = Array.from({ length: FORM_ELEMENTS_MAX }, () => make("field"))
    expect(issues(flat)).toEqual([])
  })

  it("rejects a form deeper than the limit with form.limits only", () => {
    const found = issues(nest(FORM_DEPTH_MAX + 2))
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ params: { rule: "form.limits" } })
  })

  it("rejects too many elements before the recursive parse", () => {
    const flat = Array.from({ length: FORM_ELEMENTS_MAX + 1 }, () => ({
      type: "field",
      attribute: "a",
      bogus: 1,
    }))
    const found = issues(flat)
    // Один issue лімітів: жоден елемент не розібрано (інакше було б 201 ключ).
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ params: { rule: "form.limits" } })
  })

  it("rejects an over-deep form without recursing into it", () => {
    let tree: unknown[] = [make("field")]
    for (let i = 0; i < 5000; i++)
      tree = [{ type: "group", children: tree, bogus: 1 }]
    const found = issues(tree)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ params: { rule: "form.limits" } })
  })
})
