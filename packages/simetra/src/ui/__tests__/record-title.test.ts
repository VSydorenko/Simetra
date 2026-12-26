import { expect, it } from "vitest"
import type { RowView } from "simetra/data/react"
import { key, task } from "../../data/store/__tests__/core-support"
import { recordTitle } from "../record-title"

const entry = { ...task, presentation: { attribute: "title" } }
const row = (state: string, title?: unknown) =>
  ({ key: key(1), state, values: { title } }) as unknown as RowView

it.each([
  ["the presentation", row("synced", "First"), "First"],
  ["an edited row", row("pending", "First"), "First"],
  ["an empty presentation", row("synced", ""), "Unnamed"],
  ["no presentation", row("synced"), "Unnamed"],
  ["hidden", row("hidden", "First"), undefined],
  ["removed", row("removed", "First"), undefined],
  ["not read", undefined, undefined],
])("%s", (_, shown, title) => {
  expect(recordTitle(shown, entry, "Unnamed")).toBe(title)
})
