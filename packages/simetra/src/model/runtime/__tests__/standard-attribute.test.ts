import { expect, it } from "vitest"
import * as actions from "../../kinds/actions"
import type { KindAction } from "../../kinds/actions"
import { USER_PLATFORM_COLUMNS } from "../../kinds/catalog"
import { RECORD_FLAGS } from "../standard-attribute"

// Нова дія з переходом дає ознаку, якої людина інакше не побачила б: ні поля,
// ні колонки вона не має. Позначку видалення показує сам запис.
it("the state flags are the columns the transitions of the kinds change", () => {
  const changed = Object.values(actions).flatMap((value) => {
    const column = (value as Partial<KindAction>).transition?.column
    return column === undefined || column === "deletionMark" ? [] : [column]
  })
  expect(new Set(RECORD_FLAGS)).toEqual(
    new Set([...changed, USER_PLATFORM_COLUMNS.invalid.logicalName])
  )
})
