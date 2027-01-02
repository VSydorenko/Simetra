// @vitest-environment jsdom
import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { catalogIndex, type OrderBy } from "simetra/model"
import {
  OBJECTS,
  TASK,
  key,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import type { FakeSource } from "../../../data/store/testing/fake-source"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { listQuery } from "../../list/list-host"
import { NewCardHost } from "../new-card-host"
import { flush, opened, save, type } from "./new-card.support"

// Група — різновид запису, якого потім не змінити: хибно збережене лишилось би.
const OWN = "00000000-0000-4000-8000-000000000701"
const attribute = (name: string, extra: object = {}) =>
  catalogEntryAttribute({ name, column: name, ...extra })
const flag = attribute("isFolder", {
  ...{ id: `${task.id}#isFolder`, type: "Boolean", maxLength: undefined },
})
const entry = {
  presentation: { attribute: "title" },
  attributes: [
    ...task.attributes.map((one) =>
      one.name === "title" ? { ...one, id: `${task.id}#title` } : one
    ),
    attribute("own", { id: OWN, defaultValue: "usual" }),
    attribute("parent", {
      ...{
        id: `${task.id}#parent`,
        type: "Ref",
        ref: { object: task.id, constraint: "self_fk" },
      },
      maxLength: undefined,
    }),
    flag,
  ],
}
const seed = (fake: FakeSource) => {
  fake.insert(TASK, { ...taskValues(3), isFolder: true })
  fake.insert(TASK, { ...taskValues(4), isFolder: false })
}
const form = (address: { folder?: boolean; parent?: string }) =>
  opened({
    entry,
    seed,
    host: ({ object }) => createElement(NewCardHost, { object, ...address }),
  })

describe("a new folder", () => {
  it("shows the standard fields and is saved as a folder in its parent, without a usual value of an own attribute", async () => {
    const o = await form({ folder: true, parent: key(3) })
    await flush()
    expect(o.slots()).toContain("title")
    expect(o.slots()).toContain("parent")
    for (const name of ["own", "isFolder"])
      expect(o.slots()).not.toContain(name)
    expect(o.c.querySelector("[data-section]")).toBeNull()
    expect(o.c.querySelector("h1")!.textContent).toContain("folder")
    type(o, "title", "Bolts")
    await save(o)
    const { values } = o.runs()[0]!
    expect(values).toMatchObject({
      ...{ title: "Bolts", isFolder: true, parent: key(3) },
    })
    expect(values).not.toHaveProperty("own")
  })

  it("an item has its own fields and no flag", async () => {
    const o = await form({ parent: key(3) })
    await flush()
    expect(o.slots()).toContain("own")
    expect(o.slots()).not.toContain("isFolder")
    type(o, "title", "Bolt")
    await save(o)
    const { values } = o.runs()[0]!
    expect(values).toMatchObject({ parent: key(3), own: "usual" })
    expect(values.isFolder).not.toBe(true)
  })

  it.each([
    ["an item", key(4)],
    ["a record nobody can read", key(999)],
  ])("%s as the parent leaves the field empty", async (_, parent) => {
    const o = await form({ folder: true, parent })
    await flush()
    type(o, "title", "Bolts")
    await save(o)
    const { values } = o.runs()[0]!
    expect(values).toMatchObject({ isFolder: true })
    expect(values.parent ?? null).toBeNull()
  })
})

describe("the order of a list", () => {
  const index = catalogIndex(OBJECTS)
  const orderOf = (orderBy: OrderBy, attributes = entry.attributes) =>
    listQuery({ ...task, attributes }, index, { orderBy }).orderBy
  const by = (attribute: string): OrderBy[number] => ({
    ...{ attribute, direction: "asc" },
    // Ключ порожнім не буває.
    ...(attribute === task.keyName ? {} : { nulls: "last" }),
  })
  const first = { attribute: "isFolder", direction: "desc" }

  it("folders stand first in any order; the last member of a full one gives its place", () => {
    expect(orderOf([by("title")])).toEqual([first, by("title")])
    expect(orderOf(["a", "b", "c", "d", task.keyName].map(by))).toEqual([
      first,
      ...["a", "b", "c", task.keyName].map(by),
    ])
    expect(orderOf([by("isFolder")])).toEqual([by("isFolder")])
    expect(orderOf([by("title")], task.attributes)).toEqual([by("title")])
  })
})
