import {
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogInterfaceObject,
  type TableChoice,
} from "simetra/model"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { budgetFor, propertyRun } from "../../../../test/property-run"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { cardFields } from "../../fields"
import {
  availableColumns,
  chosenColumns,
  declaredOrder,
  showing,
  usualColumns,
} from "../list-columns"

const OWNER = catalogEntry().id
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const standard = (logicalName: string) =>
  standardElementId(OWNER, { logicalName })

const attribute = (
  name: string,
  id: string,
  extra: Partial<CatalogEntryAttribute> = {}
) =>
  catalogEntryAttribute({
    name,
    column: name,
    id,
    maxLength: undefined,
    ...extra,
  })
/** Пише лише система. */
const kept = { insert: false, update: false } as const

// Проєкт зі `snake_case`: стандартний реквізит упізнають за id, а не за іменем.
const entry = catalogEntry({
  tabularSections: [],
  attributes: [
    attribute("number", standard("number")),
    attribute("is_posted", standard("posted"), {
      type: "Boolean",
      ...kept,
    }),
    attribute("is_published", standard("published"), {
      type: "Boolean",
      ...kept,
    }),
    attribute("posted_by", standard("postedBy"), { type: "UUID", ...kept }),
    attribute("deletion_mark", standard("deletionMark"), {
      type: "Boolean",
      ...kept,
    }),
    attribute("created_at", standard("createdAt"), {
      type: "DateTime",
      ...kept,
    }),
    attribute("comment", uuid(1)),
    attribute("secret", uuid(2)),
    attribute("body", uuid(3), { load: "lazy" }),
    attribute("scope", uuid(4), { service: true }),
  ],
})

/** `secret` застосунок не пропонує. */
const shown = (
  list?: CatalogInterfaceObject["list"]
): CatalogInterfaceObject => ({
  id: OWNER,
  icon: "book",
  form: {
    arrangement: "auto",
    threshold: 1,
    customizable: true,
    elements: [],
  },
  commands: [],
  elements: {
    attributes: [standard("number"), uuid(1), uuid(3)],
    relatedLists: [],
  },
  ...(list === undefined ? {} : { list }),
})

const names = (columns: readonly { name: string }[]) =>
  columns.map(({ name }) => name)

describe("columns of a list", () => {
  it.each<[string, CatalogInterfaceObject | undefined, string[]]>([
    [
      "no interface section",
      undefined,
      ["number", "is_posted", "is_published", "comment", "secret"],
    ],
    [
      "no declared list",
      shown(),
      ["number", "is_posted", "is_published", "comment"],
    ],
    [
      "declared, in its order; a gone and a lazy one skipped",
      shown({ columns: [uuid(1), uuid(9), uuid(3), standard("number")] }),
      ["comment", "number"],
    ],
    [
      "declared, none of them known",
      shown({ columns: [uuid(9)] }),
      ["number", "is_posted", "is_published", "comment"],
    ],
  ])("usual: %s", (_, presentation, expected) => {
    expect(names(usualColumns(entry, presentation))).toEqual(expected)
  })

  it("available: also what the system keeps, never a bare UUID or what is not offered", () => {
    const all = [
      "number",
      "is_posted",
      "is_published",
      "deletion_mark",
      "created_at",
      "comment",
    ]
    expect(names(availableColumns(entry, shown()))).toEqual(all)
    // Оголошене в списку пропонується завжди.
    expect(
      names(availableColumns(entry, shown({ columns: [uuid(2)] })))
    ).toEqual([...all, "secret"])
  })

  // Каталог дає стандартному посиланню шапки `Ref`: власника вибирає людина,
  // автора пише система.
  it("a standard reference: a filled one is usual, an author is only available", () => {
    const ref = { object: uuid(90), constraint: "fk" }
    const owned = catalogEntry({
      tabularSections: [],
      attributes: [
        attribute("owner", standard("owner"), { type: "Ref", ref }),
        attribute("created_by", standard("createdBy"), {
          type: "Ref",
          ref,
          ...kept,
        }),
        attribute("comment", uuid(1)),
      ],
    })
    expect(names(usualColumns(owned, undefined))).toEqual(["owner", "comment"])
    expect(names(availableColumns(owned, undefined))).toEqual([
      "owner",
      "created_by",
      "comment",
    ])
    expect(names(cardFields(owned))).toEqual(["owner", "comment"])
  })

  it("chosen: in the order of the person, a gone one is not shown and not forgotten", () => {
    const choose = (...ids: string[]) => {
      const { shown: columns, unknown } = chosenColumns(
        {
          available: availableColumns(entry, shown()),
          usual: usualColumns(entry, shown()),
        },
        ids
      )
      return [names(columns), unknown]
    }
    expect(choose(uuid(1), uuid(9), standard("createdAt"))).toEqual([
      ["comment", "created_at"],
      [uuid(9)],
    ])
    // `secret` застосунок більше не пропонує: вимкнути її не було б де.
    expect(choose(uuid(2), uuid(1))).toEqual([["comment"], [uuid(2)]])
    // Жодної відомої — типові, а не порожній список.
    expect(choose(uuid(9))).toEqual([
      ["number", "is_posted", "is_published", "comment"],
      [uuid(9)],
    ])
  })

  it("the declared order is by the names of the project", () => {
    const sort = [
      { attribute: uuid(9), direction: "asc" as const },
      { attribute: standard("createdAt"), direction: "desc" as const },
      { attribute: standard("ref"), direction: "desc" as const },
    ]
    expect(declaredOrder(entry, shown({ sort }))).toEqual([
      { attribute: "created_at", direction: "desc" },
      { attribute: entry.keyName, direction: "desc" },
    ])
    expect(declaredOrder(entry, shown())).toBeUndefined()
  })

  // Поле з `offerToUser: false` у картці лишається: його лише не пропонують.
  it("the card has the fields a person fills", () => {
    expect(names(cardFields(entry))).toEqual([
      "number",
      "comment",
      "secret",
      "body",
    ])
  })
})

describe("the place of a column this build does not know", () => {
  // Відомі — великі літери, невідомі — малі.
  const KNOWN = ["A", "B", "C", "D"]
  const columns = KNOWN.map((id) => ({
    name: id,
    attribute: attribute(id, id),
  }))
  const offered = { available: columns, usual: columns.slice(0, 2) }
  const isUnknown = (id: string) => !KNOWN.includes(id)
  const of = (ids: readonly string[]) =>
    ids.map((id) => columns.find(({ name }) => name === id)!)
  const show = (before: string, next: string) =>
    showing(offered, { columns: [...before] }, of([...next]))

  it.each([
    ["after the one it stood after", "AxB", "BA", "BAx"],
    ["after the nearest one that is left", "ABxC", "AC", "AxC"],
    ["first when none before it is left", "AxB", "B", "xB"],
    ["several in a row keep their order", "AxyB", "BA", "BAxy"],
    ["several apart meet in their order", "AxByC", "AC", "AxyC"],
    ["a new column goes last", "AxB", "ABC", "AxBC"],
    ["none of them known", "xy", "AB", "xyAB"],
  ])("%s", (_, before, next, expected) => {
    const latest = { columns: [...before] }
    expect(show(before, next)(latest).columns?.join("")).toBe(expected)
  })

  it("a body changed since the press: a new unknown one is placed, a gone one does not come back", () => {
    const change = show("AxB", "BA")
    const once = change({ columns: ["A", "y", "B"] })
    expect(once.columns).toEqual(["B", "A", "y"])
    expect(change(once)).toEqual(once)
    expect(change({})).toEqual({ columns: ["B", "A"] })
  })

  type Change = (latest: TableChoice) => TableChoice
  type Step =
    | { readonly kind: "show"; readonly next: readonly string[] }
    | { readonly kind: "width"; readonly id: string; readonly px: number }
    | { readonly kind: "look"; readonly stripes: boolean }
  const BODY = fc.shuffledSubarray([...KNOWN, "x", "y/y", "z#z"], {
    minLength: 1,
  })
  const STEP = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant("show" as const),
        next: fc.shuffledSubarray(KNOWN, { minLength: 1 }),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("width" as const),
        id: fc.constantFrom(...KNOWN),
        px: fc.integer({ min: 60, max: 2000 }),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("look" as const),
        stripes: fc.boolean(),
      }),
    }
  )
  const changeOf = (now: TableChoice, step: Step): Change => {
    switch (step.kind) {
      case "show":
        return showing(offered, now, of(step.next))
      case "width":
        return (latest) => ({
          ...latest,
          widths: { ...latest.widths, [step.id]: step.px },
        })
      case "look":
        return (latest) => ({ ...latest, look: { stripes: step.stripes } })
    }
  }

  it(
    "holds through any chain of changes, and the chain laid again changes nothing",
    () => {
      fc.assert(
        fc.property(
          BODY,
          fc.array(STEP, { minLength: 1, maxLength: 8 }),
          (body, steps) => {
            const start: TableChoice = { columns: body }
            const chain: Change[] = []
            const all = (from: TableChoice) =>
              chain.reduce((latest, change) => change(latest), from)
            const states = [start]
            for (const step of steps) {
              const before = states.at(-1)!
              chain.push(changeOf(before, step))
              const after = all(start)
              states.push(after)
              if (step.kind !== "show") {
                expect(after.columns).toEqual(before.columns)
                continue
              }
              const ids = after.columns!
              expect(ids.filter((id) => !isUnknown(id))).toEqual(step.next)
              // Перед невідомою — найближча з тих, що стояли перед нею й лишились.
              const old = before.columns!
              const unknown = old.filter(isUnknown)
              expect(ids.filter(isUnknown).sort()).toEqual([...unknown].sort())
              for (const id of unknown)
                expect(ids[ids.indexOf(id) - 1]).toBe(
                  old
                    .slice(0, old.indexOf(id))
                    .filter((one) => ids.includes(one))
                    .at(-1)
                )
            }
            // Запис міг статись після будь-якої зі змін.
            for (const written of states)
              expect(all(written)).toEqual(states.at(-1))
          }
        ),
        propertyRun("shown-columns", { seed: 1642, runs: 1000 })
      )
    },
    budgetFor(10_000, 1000)
  )
})
