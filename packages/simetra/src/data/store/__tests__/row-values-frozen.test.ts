import type { CatalogEntry } from "simetra/model"
import { frozenValues } from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { DataError } from "../../errors"
import { mergeVersioned } from "../object-store"
import { rowFromMarker } from "../source"
import type { ServerRow, ViewSpec } from "../types"
import {
  ORG,
  S,
  TASK,
  isValued,
  key,
  org,
  settle,
  setup,
  task,
  taskValues,
  watch,
} from "./core-support"

/*
 * Підтверджені значення, які віддає ядро, лише для читання
 * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»):
 * зміна на місці кидає, а не змінює сховища. Кожен вхід рядка — свій випадок:
 * пропущений вхід лишив би живим саме його.
 */

const EPOCH = "e".repeat(64)
const json = (name: string) =>
  catalogEntryAttribute({ name, column: name, type: "Json" })
const TAGGED: CatalogEntry = {
  ...task,
  attributes: task.attributes.map((a) =>
    a.name === "title" ? { ...a, type: "Json" as const } : a
  ),
  tabularSections: [
    catalogEntrySection({
      attributes: [...task.tabularSections[0]!.attributes, json("extra")],
    }),
  ],
}
const TAGGED_ORG: CatalogEntry = { ...org, attributes: [json("tags")] }
const tagged = () => ({ tags: ["a"], size: { w: 1 } })
const SECTION: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: key(1),
  section: "lines",
}
const CARD: ViewSpec = { kind: "card", object: TASK, key: key(1) }

function world() {
  const h = setup({ objects: [TAGGED, TAGGED_ORG], epoch: EPOCH })
  h.fake.insert(ORG, { ref: S, tags: tagged() })
  h.fake.insert(TASK, taskValues(1, { title: tagged(), notes: "n" }))
  h.fake.setLines(TASK, key(1), "lines", [
    { ref: key(901), lineNumber: 1, qty: 1, extra: tagged() },
  ])
  return h
}

/** Every level of `values` refuses a change, and nothing is changed. */
function expectReadOnly(values: unknown, field: string) {
  const row = values as Record<string, ReturnType<typeof tagged>>
  const before = structuredClone(values)
  expect(before).toHaveProperty(field, tagged())
  for (const change of [
    () => void (row[field] = tagged()),
    () => void row[field]!.tags.push("z"),
    () => void (row[field]!.size.w = 9),
  ])
    expect(change).toThrow(TypeError)
  expect(values).toEqual(before)
}

async function shown(h: ReturnType<typeof world>, spec: ViewSpec) {
  const view = h.core.view(spec)
  watch(view)
  await settle()
  const { rows, section } = view.getSnapshot()
  const row = rows[0]
  return {
    values: isValued(row) ? row.values : undefined,
    refs: isValued(row) ? row.refs : undefined,
    section,
  }
}

describe("the confirmed values are read only at every level", () => {
  it.each<[string, ViewSpec]>([
    ["a list", { kind: "full", object: TASK, orderBy: [] } as never],
    ["a card", CARD],
  ])("an answer row in %s, and the target of its include", async (_, spec) => {
    const h = world()
    const { values, refs } = await shown(h, {
      ...spec,
      include: ["org"],
    } as never)
    expectReadOnly(values, "title")
    expectReadOnly((refs!.org as { values: unknown }).values, "tags")
  })

  it("the row of a settled write", async () => {
    const h = world()
    await shown(h, CARD)
    const { version } = h.fake.row(TASK, key(1))!
    const result = await h.core.update(
      TASK,
      key(1),
      { notes: "x" },
      { expectedVersion: version }
    ).settled
    expect(result.ok).toBe(true)
    expectReadOnly(result.ok && result.rows[0]?.values, "title")
  })

  it("the copies of a partial marker", () => {
    const entry = {
      ...TAGGED,
      attributes: TAGGED.attributes.map((a) =>
        a.name === "title" ? { ...a, copy: true as const } : a
      ),
    }
    const held = { key: key(1), version: 1, values: frozenValues({}) }
    const copies = { title: tagged() }
    const row = rowFromMarker(entry, held, { known: 0, copies })
    expectReadOnly(row.values, "title")
  })

  // Тип — сторож нового входу: копія замороженого значення не заморожена.
  it("a spread of frozen values is not frozen, and its type says so", () => {
    const values = frozenValues({ title: tagged() })
    const copy = { ...values, notes: "n" }
    expect(Object.isFrozen(copy)).toBe(false)
    // @ts-expect-error -- рядок будує лише `frozenValues`.
    const row: ServerRow = { key: key(1), version: 1, values: copy }
    expect(row.values).toBe(copy)
  })

  it("a row merged from two answers", () => {
    const row = (values: Record<string, unknown>) => ({
      key: key(1),
      version: 1,
      values: frozenValues(values),
    })
    const merged = mergeVersioned(row({ notes: "n" }), row({ title: tagged() }))
    expectReadOnly(merged!.values, "title")
  })

  it("the lines of a tabular section", async () => {
    const { section } = await shown(world(), SECTION)
    expectSection(section)
  })
})

/** The section, its list and each line refuse a change too. */
function expectSection(section: Awaited<ReturnType<typeof shown>>["section"]) {
  const lines = section!.lines as unknown as { key: string; values: unknown }[]
  expect(lines).toHaveLength(1)
  expect(() => lines.pop()).toThrow(TypeError)
  expect(() => (lines[0]!.key = "x")).toThrow(TypeError)
  expect(() => ((section as { lines: unknown }).lines = [])).toThrow(TypeError)
  expectReadOnly(lines[0]!.values, "extra")
}

describe("a hydrated snapshot", () => {
  async function snapshot() {
    const from = world()
    watch(from.core.view(CARD))
    watch(from.core.view(SECTION))
    await settle()
    return structuredClone(from.core.dehydrate())
  }
  /** The object the snapshot carries for the `Json` value in `field`. */
  const inside = (value: unknown, field: string): Record<string, unknown>[] =>
    typeof value !== "object" || value === null
      ? []
      : Object.entries(value).flatMap(([name, item]) =>
          name === field ? [value as never] : inside(item, field)
        )

  it("its rows and lines are read only; the object of the application is not frozen", async () => {
    const sent = await snapshot()
    const h = world()
    h.core.hydrate(sent)
    const card = h.core.view(CARD)
    const lines = h.core.view(SECTION)
    watch(card)
    watch(lines)
    const row = card.getSnapshot().rows[0]
    expectReadOnly(isValued(row) && row.values, "title")
    expectSection(lines.getSnapshot().section)
    for (const field of ["title", "extra"]) {
      const [own] = inside(sent, field)
      expect(Object.isFrozen(own)).toBe(false)
      ;(own![field] as ReturnType<typeof tagged>).tags.push("mine")
    }
    expectReadOnly(isValued(row) && row.values, "title")
  })

  it.each(["title", "extra"])(
    "a value without a full copy in %s: the snapshot is invalid",
    async (field) => {
      const sent = await snapshot()
      const [own] = inside(sent, field)
      const cycle = own![field] as Record<string, unknown>
      cycle.self = cycle
      const refused = () => world().core.hydrate(sent)
      expect(refused).toThrow(DataError)
      expect(refused).toThrow(
        expect.objectContaining({ code: "data.snapshot-invalid" })
      )
    }
  )
})
