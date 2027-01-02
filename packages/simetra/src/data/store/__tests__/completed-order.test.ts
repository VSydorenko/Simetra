import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CatalogEntry, OrderBy } from "simetra/model"
import { coreInternals } from "../core"
import type { CoreSnapshot, ViewSpec } from "../types"
import {
  TASK,
  isPage,
  key,
  keysIn,
  rankAttribute,
  rankedTask,
  org,
  seed,
  settle,
  setup,
  watch,
} from "./core-support"
import { DEAL, byClient, dealSetup } from "./foreign-support"

/*
 * Порядок за одним власним порожнім полем із порожніми не на типовому місці:
 * сервер читає його індексом, лише коли запит назвав ключ останнім у напрямку
 * поля (`server/read.ts::pagePasses`). Дописує ключ форма вигляду.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const KEY = rankedTask.keyName
/** The ranked task with a field that is never empty and an enumeration. */
const many: CatalogEntry = {
  ...rankedTask,
  attributes: [
    ...rankedTask.attributes,
    { ...rankAttribute, name: "must", column: "must", notNull: true },
    {
      ...rankAttribute,
      ...{ name: "grade", column: "grade", type: "Ref" },
      enumValues: [{ name: "High", label: "high" }],
    },
  ],
}
const OBJECTS = [rankedTask, org]
const by = (
  attribute: string,
  direction: "asc" | "desc",
  nulls?: "first" | "last"
): OrderBy[number] => ({
  attribute,
  direction,
  ...(nulls === undefined ? {} : { nulls }),
})
const window = (orderBy: OrderBy, pageSize = 2): ViewSpec => ({
  kind: "window",
  object: TASK,
  orderBy,
  pageSize,
})

describe("the order of a list by one own field", () => {
  it.each<[string, OrderBy, "asc" | "desc" | undefined]>([
    ["desc, nulls last", [by("rank", "desc", "last")], "desc"],
    ["asc, nulls first", [by("rank", "asc", "first")], "asc"],
    ["desc without nulls", [by("rank", "desc")], undefined],
    ["desc, nulls first", [by("rank", "desc", "first")], undefined],
    ["asc, nulls last", [by("rank", "asc", "last")], undefined],
    ["a field that is never empty", [by("must", "desc", "last")], undefined],
    ["an enumeration", [by("grade", "desc", "last")], undefined],
    [
      "the key is named already",
      [by("rank", "desc", "last"), by(KEY, "asc")],
      undefined,
    ],
    ["two fields", [by("rank", "desc", "last"), by("title", "asc")], undefined],
  ])("%s", (_, orderBy, completed) => {
    const { core } = setup({ objects: [many, org] })
    const { registry } = coreInternals(core)
    const expected =
      completed === undefined ? orderBy : [...orderBy, by(KEY, completed)]
    for (const kind of ["window", "full"] as const) {
      const form = registry.formOf({ kind, object: TASK, orderBy })
      expect("orderBy" in form.spec && form.spec.orderBy).toEqual(expected)
      // Той, хто написав ключ сам, дістає той самий вигляд.
      expect(form.specKey).toBe(
        registry.formOf({ kind, object: TASK, orderBy: expected }).specKey
      )
    }
  })

  it("a field through references stays as written", () => {
    const { registry } = coreInternals(dealSetup().core)
    const orderBy = byClient("desc")
    const form = registry.formOf({ kind: "window", object: DEAL, orderBy })
    expect("orderBy" in form.spec && form.spec.orderBy).toEqual(orderBy)
  })

  it("equal values stand by the key in the direction of the order, in the query and on the client alike", async () => {
    const orderBy = [by("rank", "desc", "last")]
    const order = [3, 2, 1, 6, 5, 4].map(key)
    const h = setup({ objects: OBJECTS })
    seed(h.fake, 1, 6)
    for (const n of [1, 2, 3]) h.fake.edit(TASK, key(n), { rank: 7 })
    for (const n of [4, 5, 6]) h.fake.edit(TASK, key(n), { rank: null })
    const list = h.core.view(window(orderBy))
    watch(list)
    await settle()
    for (let i = 0; i < 3; i++) {
      list.loadAfter()
      await settle()
    }
    expect(keysIn(list.getSnapshot())).toEqual(order)
    // `full` розставляє рядки сам.
    const full = h.core.view({ kind: "full", object: TASK, orderBy })
    watch(full)
    await settle()
    expect(keysIn(full.getSnapshot())).toEqual(order)
    for (const snapshot of [list.getSnapshot(), full.getSnapshot()])
      expect(snapshot).toMatchObject({ needsRefresh: false, hasNewRows: false })
    const sent = h.fake.log
      .filter(isPage)
      .map(({ query }) =>
        query !== undefined && "orderBy" in query ? query.orderBy : undefined
      )
    expect(new Set(sent.map((one) => JSON.stringify(one)))).toEqual(
      new Set([JSON.stringify([...orderBy, by(KEY, "desc")])])
    )
  })

  it("the page of the server and the list of the browser are one form", async () => {
    const spec = window([by("rank", "desc", "last")])
    const server = setup({ objects: OBJECTS })
    seed(server.fake, 1, 2)
    watch(server.core.view(spec))
    await settle()
    const html = JSON.parse(
      JSON.stringify(server.core.dehydrate())
    ) as CoreSnapshot
    const h = setup({ objects: OBJECTS })
    h.core.hydrate(html)
    expect(keysIn(h.core.view(spec).getSnapshot())).toEqual([key(2), key(1)])
    expect(h.fake.log).toHaveLength(0)
  })
})
