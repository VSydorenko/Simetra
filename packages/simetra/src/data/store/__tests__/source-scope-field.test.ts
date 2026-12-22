import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CommandFailure,
  type CatalogEntry,
  type SourceAdapter,
} from "simetra/model"
import { coreInternals } from "../core"
import { includedFrom } from "../include"
import { serverRow } from "../source"
import type { FakeSource } from "../testing/fake-source"
import type { ViewSpec } from "../types"
import { EPOCH, K, harness, mounted } from "./overlay-harness"
import {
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
 * Межа джерела: рядок скоупленого об'єкта без поля скоупу сховище не бере
 * (`docs/architecture/data-read.md` «Адаптер джерела»). Інакше версія рядка
 * росла б, а пара прав лишалась би старою.
 */

const T = "00000000-0000-4000-8000-0000000000b2"
const DETAIL =
  'A row of Catalog.Task has no scope field "org". Every row of a scoped object carries its key, version and scope. Return the column "org_id" in every row of the answer.'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

/** Адаптер застосунку, що з вказаної миті губить колонку скоупу задач. */
function omitting() {
  const state = { omit: false }
  const adapter = (fake: FakeSource): SourceAdapter => ({
    capabilities: fake.adapter.capabilities,
    async read(items) {
      const answer = await fake.adapter.read(items)
      if (!state.omit) return answer
      return {
        ...answer,
        items: answer.items.map((item) =>
          item.ok && "rows" in item.value
            ? {
                ...item,
                value: {
                  ...item.value,
                  rows: item.value.rows.map((row) => {
                    const rest = { ...(row as Record<string, unknown>) }
                    delete rest.org_id
                    return rest
                  }),
                },
              }
            : item
        ),
      }
    },
  })
  return { state, adapter }
}

const FORMS: readonly (readonly [string, ViewSpec])[] = [
  ["full", { kind: "full", object: TASK }],
  ["window", { kind: "window", object: TASK }],
  ["keys", { kind: "keys", object: TASK, keys: [key(1)] }],
  ["card", { kind: "card", object: TASK, key: key(1) }],
]

/** Рядок прочитано в скоупі S; далі він переїхав у T, а адаптер губить скоуп. */
async function moved(spec: ViewSpec, omit: boolean) {
  const { state, adapter } = omitting()
  const h = setup({ adapter })
  h.fake.insert(TASK, taskValues(1, { title: "in S" }))
  const view = h.core.view(spec)
  watch(view)
  await settle()
  h.fake.edit(TASK, key(1), { org: T, title: "in T" })
  state.omit = omit
  void h.core.revalidate(TASK, { visibleOnly: false })
  await settle()
  const entry = () => coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))
  const titles = () =>
    view
      .getSnapshot()
      .rows.map((row) => (isValued(row) ? row.values.title : row.state))
  return { h, view, entry, titles }
}

describe("a read answer without the scope field", () => {
  it.each(FORMS)(
    "a %s view shows the refusal and the store keeps version and pair together",
    async (_, spec) => {
      const { h, view, entry } = await moved(spec, true)
      expect(h.fake.row(TASK, key(1))!.version).toBe(2)
      expect(entry()).toMatchObject({ version: 1, scope: taskValues(1).org })
      expect(view.getSnapshot()).toMatchObject({
        status: "error",
        error: { code: "command.internal", detail: DETAIL },
      })
    }
  )

  it.each([
    ["with the scope field the row goes", false, []],
    ["without it no value of the pair was taken", true, ["in S"]],
  ] as const)(
    "after a purge of the new pair: %s",
    async (_, omit, expected) => {
      const { h, titles } = await moved({ kind: "full", object: TASK }, omit)
      h.core.commit((w) => w.purge(TASK, { scope: T }), h.core.token())
      await settle()
      expect(titles()).toEqual(expected)
    }
  )
})

describe("other rows of an answer", () => {
  const wire = { ref: key(1), version: 3, title: "x" }

  it("refuses an include target without its scope field", () => {
    const read = (target: Record<string, unknown>) =>
      includedFrom(
        [{ attribute: "subject", target: TASK, entry: task }],
        [{ subject: key(1) }],
        { [TASK]: [target] },
        null
      )
    expect(read({ ...wire, org: T }).get(TASK)?.rows).toHaveLength(1)
    expect(() => read(wire)).toThrow(CommandFailure)
  })

  it("a run result without it says that the write was applied", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.transform = (value) => ({
      ...value,
      rows: (value.rows as Record<string, unknown>[]).map((row) => {
        const rest = { ...row }
        delete rest.org_id
        return rest
      }),
    })
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.internal", fate: "applied", detail: DETAIL },
    })
    expect(h.fake.row(TASK, K)!.values.title).toBe("new")
  })
})

describe("rows the rule does not refuse", () => {
  const unscoped: CatalogEntry = { ...task }
  delete unscoped.scopeColumn
  delete unscoped.scopeKindId

  it.each([
    ["an unscoped object", unscoped, {}],
    ["the root of a scope kind: its key is the scope", org, {}],
    ["a scope field present with null", task, { org: null }],
  ] as const)("%s", (_, entry, extra) => {
    const values = { ref: key(1), version: 3, ...extra }
    expect(serverRow(entry, values, EPOCH)).toEqual({
      key: key(1),
      version: 3,
      versionEpoch: EPOCH,
      values,
    })
  })
})
