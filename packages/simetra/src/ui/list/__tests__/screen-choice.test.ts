import type { ConditionKind, ScreenChoice } from "simetra/model"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { budgetFor, propertyRun } from "../../../../test/property-run"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import {
  screenBody,
  screenFields,
  settingKind,
  settingTitle,
  showingFields,
  withoutScreen,
  type DeclaredField,
  type ListTableChoice,
  type OfferedFields,
} from "../screen-choice"

/** Поля над списком: що показано й що лишається в тілі (#1806). */

// Відомі — великі літери, невідомі — малі. `N` у цій збірці є, а умови не бере.
const KNOWN = ["A", "B", "C", "D"]
const columns = [...KNOWN, "N"].map((id) => ({
  name: id,
  attribute: catalogEntryAttribute({ name: id, column: id, id }),
}))
const KINDS: readonly ConditionKind[] = ["contains", "starts", "eq"]
const offeredWith = (declared: readonly DeclaredField[]): OfferedFields => ({
  available: columns,
  declared,
  kindsOf: ({ name }) => (name === "N" ? [] : KINDS),
})
const declared: readonly DeclaredField[] = [
  { id: "A", kind: "eq", title: { en: "First" } },
  { id: "gone", kind: "eq" },
  { id: "B", kind: "range" },
]
const offered = offeredWith(declared)
const of = (ids: readonly string[]) =>
  ids.map((id) => columns.find(({ name }) => name === id)!)
const shown = (screen: ScreenChoice | undefined) =>
  screenFields(offered, screen).map(({ column, kind, title }) => [
    column.name,
    kind,
    title,
  ])

describe("the fields over a list", () => {
  it.each<[string, ScreenChoice | undefined, unknown[]]>([
    [
      "not chosen — declared; a kind the field has not gives way to the usual one",
      undefined,
      [
        ["A", "eq", { en: "First" }],
        ["B", "contains", undefined],
      ],
    ],
    ["all taken off — none", { fields: [] }, []],
    ["none of them known — none", { fields: ["x", "y"] }, []],
    [
      "chosen: in the order of the person, without what has no condition",
      { fields: ["C", "x", "N", "A"] },
      [
        ["C", "contains", undefined],
        ["A", "eq", { en: "First" }],
      ],
    ],
    [
      "the kind and the title of the person before the declared ones",
      { kinds: { A: "starts" }, titles: { A: "Mine" } },
      [
        ["A", "starts", "Mine"],
        ["B", "contains", undefined],
      ],
    ],
    [
      "a kept kind the field no longer has gives way to the declared one",
      { fields: ["A"], kinds: { A: "range" } },
      [["A", "eq", { en: "First" }]],
    ],
  ])("%s", (_, screen, expected) => {
    expect(shown(screen)).toEqual(expected)
  })

  it("the first change of the order takes the declared ones with it, also one not known", () => {
    const { screen } = showingFields(offered, {}, of(["B", "A", "C"]))({})
    expect(screen).toEqual({ fields: ["B", "A", "gone", "C"] })
  })

  it("a body changed since the press: a new unknown one is placed, a gone one does not come back", () => {
    const change = showingFields(
      offered,
      { screen: { fields: ["A", "x", "B"] } },
      of(["B", "A"])
    )
    const once = change({ screen: { fields: ["A", "y", "B"] } })
    expect(once.screen?.fields).toEqual(["B", "A", "y"])
    expect(change(once)).toEqual(once)
  })

  it.each([
    ["spaces and line breaks", "  Our\r\ncode ", "Our code"],
    ["the limit", "a".repeat(201), "a".repeat(200)],
    ["a symbol on the limit", `${"a".repeat(199)}😀`, "a".repeat(199)],
  ])("a title is one line the schema takes: %s", (_, text, title) => {
    expect(settingTitle("A", text)({}).screen).toEqual({ titles: { A: title } })
  })

  it("nothing but an empty order is a choice", () => {
    expect(screenBody(undefined)).toBeUndefined()
    expect(screenBody({ kinds: {}, titles: {} })).toBeUndefined()
    expect(screenBody({ fields: [], kinds: {} })).toStrictEqual({ fields: [] })
  })

  type Step =
    | { readonly kind: "show"; readonly next: readonly string[] }
    | {
        readonly kind: "kind"
        readonly id: string
        readonly to: ConditionKind
      }
    | { readonly kind: "title"; readonly id: string; readonly to: string }
    | { readonly kind: "width"; readonly px: number }
    | { readonly kind: "reset" }
  const isUnknown = (id: string) => !KNOWN.includes(id)
  const ORDER = fc.shuffledSubarray([...KNOWN, "x", "y/y", "N"])
  const ID = fc.constantFrom(...KNOWN)
  const STEP: fc.Arbitrary<Step> = fc.oneof(
    {
      weight: 5,
      arbitrary: fc.record({
        kind: fc.constant("show" as const),
        next: fc.shuffledSubarray(KNOWN),
      }),
    },
    fc.record({
      kind: fc.constant("kind" as const),
      id: ID,
      to: fc.constantFrom(...KINDS),
    }),
    fc.record({
      kind: fc.constant("title" as const),
      id: ID,
      to: fc.constantFrom("", "Mine", "Other"),
    }),
    fc.record({
      kind: fc.constant("width" as const),
      px: fc.integer({ min: 60, max: 2000 }),
    }),
    fc.constant({ kind: "reset" as const })
  )

  it(
    "an id not known holds its place through any chain of changes, and the chain laid again changes nothing",
    () => {
      fc.assert(
        fc.property(
          ORDER,
          fc.option(ORDER, { nil: undefined }),
          fc.array(STEP, { minLength: 1, maxLength: 8 }),
          (usual, fields, steps) => {
            const some = offeredWith(usual.map((id) => ({ id, kind: "eq" })))
            const changeOf = (now: ListTableChoice, step: Step) => {
              switch (step.kind) {
                case "show":
                  return showingFields(some, now, of(step.next))
                case "kind":
                  return settingKind(step.id, step.to)
                case "title":
                  return settingTitle(step.id, step.to)
                case "width":
                  return (latest: ListTableChoice) => ({
                    ...latest,
                    widths: { A: step.px },
                  })
                case "reset":
                  return withoutScreen
              }
            }
            const start: ListTableChoice = {
              look: { lines: true },
              ...(fields && { screen: { fields } }),
            }
            const chain: ((latest: ListTableChoice) => ListTableChoice)[] = []
            const all = (from: ListTableChoice) =>
              chain.reduce((latest, change) => change(latest), from)
            const states = [start]
            for (const step of steps) {
              const before = states.at(-1)!
              chain.push(changeOf(before, step))
              const after = all(start)
              states.push(after)
              expect(after.look).toEqual(start.look)
              if (step.kind === "reset") {
                expect(after.screen).toBeUndefined()
                continue
              }
              if (step.kind !== "show") {
                expect(after.screen?.fields).toEqual(before.screen?.fields)
                continue
              }
              const ids = after.screen!.fields!
              expect(ids.filter((id) => !isUnknown(id))).toEqual(step.next)
              // Перед невідомим — найближчий із тих, що стояли перед ним.
              const old = before.screen?.fields ?? usual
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
        propertyRun("screen-fields", { seed: 1806, runs: 1000 })
      )
    },
    budgetFor(10_000, 1000)
  )
})
