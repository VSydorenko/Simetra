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
 * Межа джерела: рядок скоупленого об'єкта без значення скоупу сховище не бере
 * (`docs/architecture/data-read.md` «Адаптер джерела»). Інакше версія рядка
 * росла б, а пара прав лишалась би старою.
 */

const T = "00000000-0000-4000-8000-0000000000b2"
const DETAIL =
  'A row of Catalog.Task has no value in the scope field "org". Every row of a scoped object carries its key, version and scope. Return the column "org_id", never empty, in every row of the answer.'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Defect = "missing" | "null" | "empty"

/** Рядок відповіді з дефектом колонки скоупу. */
function broken(row: unknown, defect: Defect): Record<string, unknown> {
  const rest = { ...(row as Record<string, unknown>) }
  if (defect === "missing") delete rest.org_id
  else rest.org_id = defect === "null" ? null : ""
  return rest
}

/** Адаптер застосунку, що з вказаної миті псує колонку скоупу задач. */
function breaking() {
  const state: { defect: Defect | undefined } = { defect: undefined }
  const adapter = (fake: FakeSource): SourceAdapter => ({
    capabilities: fake.adapter.capabilities,
    async read(items) {
      const answer = await fake.adapter.read(items)
      const { defect } = state
      if (defect === undefined) return answer
      return {
        ...answer,
        items: answer.items.map((item) =>
          item.ok && "rows" in item.value
            ? {
                ...item,
                value: {
                  ...item.value,
                  rows: item.value.rows.map((row) => broken(row, defect)),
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

/** Рядок прочитано в скоупі S; далі він переїхав у T, а адаптер псує скоуп. */
async function moved(spec: ViewSpec, defect: Defect | undefined) {
  const { state, adapter } = breaking()
  const h = setup({ adapter })
  h.fake.insert(TASK, taskValues(1, { title: "in S" }))
  const view = h.core.view(spec)
  watch(view)
  await settle()
  h.fake.edit(TASK, key(1), { org: T, title: "in T" })
  state.defect = defect
  void h.core.revalidate(TASK, { visibleOnly: false })
  await settle()
  const entry = () => coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))
  const titles = () =>
    view
      .getSnapshot()
      .rows.map((row) => (isValued(row) ? row.values.title : row.state))
  return { h, view, entry, titles }
}

describe("a read answer without a scope value", () => {
  it.each(FORMS)(
    "a %s view shows the refusal and the store keeps version and pair together",
    async (_, spec) => {
      const { h, view, entry } = await moved(spec, "missing")
      expect(h.fake.row(TASK, key(1))!.version).toBe(2)
      expect(entry()).toMatchObject({ version: 1, scope: taskValues(1).org })
      expect(view.getSnapshot()).toMatchObject({
        status: "error",
        error: { code: "command.internal", detail: DETAIL },
      })
    }
  )

  it.each([
    ["with the scope value the row goes", undefined, []],
    ["a missing field: no value of the pair was taken", "missing", ["in S"]],
    ["a null value: no value of the pair was taken", "null", ["in S"]],
    ["an empty value: no value of the pair was taken", "empty", ["in S"]],
  ] as const)(
    "after a purge of the new pair: %s",
    async (_, defect, expected) => {
      const { h, titles } = await moved({ kind: "full", object: TASK }, defect)
      h.core.commit((w) => w.purge(TASK, { scope: T }), h.core.token())
      await settle()
      expect(titles()).toEqual(expected)
    }
  )
})

describe("other rows of an answer", () => {
  const wire = { ref: key(1), version: 3, title: "x" }

  it("refuses an include target without a scope value", () => {
    const read = (target: Record<string, unknown>) =>
      includedFrom(
        [{ attribute: "subject", target: TASK, entry: task }],
        [{ subject: key(1) }],
        { [TASK]: [target] },
        null
      )
    expect(read({ ...wire, org: T }).get(TASK)?.rows).toHaveLength(1)
    for (const extra of [{}, { org: null }, { org: "" }])
      expect(() => read({ ...wire, ...extra })).toThrow(CommandFailure)
  })

  it.each<Defect>(["missing", "null", "empty"])(
    "a run result with it %s says that the write was applied",
    async (defect) => {
      const h = harness()
      const { version } = await mounted(h)
      h.port.transform = (value) => ({
        ...value,
        operations: (value.operations as { row: unknown }[]).map(
          (operation) => ({
            ...operation,
            row: broken(operation.row, defect),
          })
        ),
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
    }
  )
})

describe("rows the rule does not refuse", () => {
  const unscoped: CatalogEntry = { ...task }
  delete unscoped.scopeColumn
  delete unscoped.scopeKindId

  it.each([
    ["an unscoped object", unscoped],
    ["the root of a scope kind: its key is the scope", org],
  ] as const)("%s", (_, entry) => {
    const values = { ref: key(1), version: 3 }
    expect(serverRow(entry, values, EPOCH)).toEqual({
      key: key(1),
      version: 3,
      versionEpoch: EPOCH,
      values,
    })
  })
})
