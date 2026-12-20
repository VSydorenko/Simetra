import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DataError } from "../../errors"
import { compileFilter, fieldInfoOf, filterCollator } from "../filter"
import { commandPackage } from "../command-package"
import { mutationStatus, onMutationStatus } from "../mutation-status"
import { bound, createCoreSource, createReadLimiter, readOne } from "../source"
import {
  createFakeSource,
  withSleep,
  TEST_FLIGHT,
} from "../testing/fake-source"
import type { Mutation, ViewSpec } from "../types"
import { OBJECTS, TASK, key, seed, settle, setup, watch } from "./core-support"
import { filterObject } from "./filter-fixture"
import { K, harness, mounted, rowOf } from "./overlay-harness"
import type { MetadataRef } from "simetra/model"

/*
 * `what` помилки `DataError` несе лише ідентифікатори (І-870-7): значення
 * полів, `baseValues`, `creatorMember`, ключі рядків і рядків ТЧ, операнди
 * фільтра не потрапляють у текст, бо помилка осідає в `MutationResult` і її
 * показує й журналить хост. Випадок на кожне місце `new DataError`
 * production-коду; сторож — у кожному каналі, який бере виклик.
 */

const GUARD = "GUARD-VALUE-7f3a"
const GUARD_KEY = key(777)
const GUARD_LINE = key(778)

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

/** The text must name the object or action, never a guard value or key. */
const clean = (error: unknown, ...keys: string[]) => {
  expect(error).toBeInstanceOf(DataError)
  const { message } = error as DataError
  for (const guard of [GUARD, GUARD_KEY, GUARD_LINE, ...keys])
    expect(message).not.toContain(guard)
  return message
}

const thrown = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error("no error")
}

const errorOf = async (mutation: Mutation) => {
  const result = await mutation.settled
  if (result.ok) throw new Error("no refusal")
  return result.error
}

describe("data.version-required", () => {
  it("update: the key and the values are not in the text", () => {
    const { core } = setup()
    const error = thrown(() =>
      core.update(TASK, GUARD_KEY, { title: GUARD }, { expectedVersion: 0 })
    )
    expect(error).toMatchObject({ code: "data.version-required" })
    expect(clean(error)).toContain(`update on ${TASK}`)
  })

  it("markDeletion: the key is not in the text", () => {
    const { core } = setup()
    const error = thrown(() =>
      core.markDeletion(TASK, GUARD_KEY, true, { expectedVersion: 0 })
    )
    expect(error).toMatchObject({ code: "data.version-required" })
    expect(clean(error)).toContain(`markDeletion on ${TASK}`)
  })

  it("perform: the key and the payload are not in the text", () => {
    const object = { kind: "catalog", name: "Item" } as unknown as MetadataRef
    const error = thrown(() =>
      commandPackage({
        action: "update",
        object,
        target: { key: GUARD_KEY, expectedVersion: 0 },
        payload: { values: { title: GUARD } },
      })
    )
    expect(error).toMatchObject({ code: "data.version-required" })
    expect(clean(error)).toContain("update on catalog.Item")
  })
})

describe("data.tabular-incomplete", () => {
  it.each([
    [
      "addLine",
      (core: ReturnType<typeof setup>["core"]) =>
        core.addLine(TASK, K, "lines", GUARD_LINE, { comment: GUARD }),
    ],
    [
      "updateLine",
      (core: ReturnType<typeof setup>["core"]) =>
        core.updateLine(
          TASK,
          K,
          "lines",
          GUARD_LINE,
          { comment: GUARD },
          { baseValues: { comment: `${GUARD}-base` } }
        ),
    ],
    [
      "removeLine",
      (core: ReturnType<typeof setup>["core"]) =>
        core.removeLine(TASK, K, "lines", GUARD_LINE),
    ],
  ])(
    "%s: line key, values and baseValues are not in the text",
    (action, call) => {
      const { core, fake } = setup()
      seed(fake, 1, 1)
      watch(core.view({ kind: "card", object: TASK, key: K }))
      const error = thrown(() => call(core))
      expect(error).toMatchObject({ code: "data.tabular-incomplete" })
      expect(clean(error, `${GUARD}-base`)).toContain(
        `${action} on ${TASK}.lines`
      )
    }
  )
})

describe("data.journal-full", () => {
  it("update, markDeletion and create settle refused without key or values", async () => {
    const h = harness({ journalMax: 1 })
    await mounted(h)
    h.port.hold = true
    h.core.update(TASK, K, { title: "a" }, { expectedVersion: 1 })
    const refused = [
      h.core.update(TASK, GUARD_KEY, { title: GUARD }, { expectedVersion: 1 }),
      h.core.markDeletion(TASK, GUARD_KEY, true, { expectedVersion: 1 }),
      h.core.create(TASK, { title: GUARD }),
    ]
    for (const mutation of refused) {
      const error = await errorOf(mutation)
      expect(error).toMatchObject({ code: "data.journal-full" })
      clean(error)
    }
    h.port.release()
    await settle()
  })
})

describe("data.mutation-erased", () => {
  it("a queued update erased by removed names the action and the object, not the key or values", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.core.update(TASK, K, { title: "a" }, { expectedVersion: version })
    const second = h.core.update(
      TASK,
      K,
      { title: GUARD },
      { expectedVersion: version }
    )
    await settle()
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card).state).toBe("removed")
    const error = await errorOf(second)
    expect(error).toMatchObject({ code: "data.mutation-erased" })
    expect(clean(error, K)).toContain(`update on ${TASK}`)
    h.port.release()
    await settle()
  })
})

describe("data.full-too-large", () => {
  it("the filter operand of the form is not in the text", async () => {
    const { core, fake } = setup({ strict: true })
    seed(fake, 1, 5_001)
    const handle = core.view({
      kind: "full",
      object: TASK,
      where: { attribute: "title", op: "ne", value: GUARD },
    })
    watch(handle)
    await settle(5_000)
    const error = handle.getSnapshot().error
    expect(error).toMatchObject({ code: "data.full-too-large" })
    expect(clean(error)).toContain(TASK)
  })
})

describe("data.views-limit", () => {
  it("the keys and the operand of the refused form are not in the text", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    const keys = (n: number): ViewSpec => ({
      kind: "keys",
      object: TASK,
      keys: [key(n)],
    })
    for (let n = 100; n < 298; n++) watch(core.view(keys(n)))
    await settle()
    watch(core.view(keys(500)))
    watch(core.view(keys(501)))
    await settle()
    const error = thrown(() =>
      core
        .view({ kind: "keys", object: TASK, keys: [GUARD_KEY, GUARD_LINE] })
        .subscribe(() => {})
    )
    expect(error).toMatchObject({ code: "data.views-limit" })
    clean(error)
  })
})

describe("data.unsupported-predicate", () => {
  it("the evaluator: the operand of an unknown attribute is not in the text", () => {
    const error = thrown(() =>
      compileFilter(
        { attribute: "nope", op: "eq", value: GUARD },
        fieldInfoOf(filterObject),
        filterCollator()
      )
    )
    expect(error).toMatchObject({ code: "data.unsupported-predicate" })
    clean(error)
  })

  it("the wire: the operand of an unknown attribute is not in the text", async () => {
    const fake = createFakeSource({ objects: OBJECTS })
    const source = bound(
      withSleep(
        createCoreSource(
          () => fake.adapter,
          fake.index,
          createReadLimiter(4),
          fake.server
        )
      ),
      TEST_FLIGHT
    )
    const error = await readOne(source, {
      object: { kind: "Catalog", name: "Task" },
      where: { attribute: "nope", op: "eq", value: GUARD },
      limit: 1,
    }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: "data.unsupported-predicate" })
    clean(error)
  })
})

describe("data.not-a-mutation", () => {
  // Чужий об'єкт несе що завгодно: текст не описує його вміст.
  const foreign = {
    id: GUARD,
    key: GUARD_KEY,
    values: { title: GUARD_LINE },
    settled: Promise.resolve({ ok: true, key: GUARD_KEY, rows: [] }),
  } as unknown as Mutation
  it.each([
    ["mutationStatus", () => mutationStatus(foreign)],
    ["onMutationStatus", () => onMutationStatus(foreign, () => {})],
  ] as const)(
    "%s: the content of the foreign object is not in the text",
    (_, call) => {
      const error = thrown(call)
      expect(error).toMatchObject({ code: "data.not-a-mutation" })
      clean(error)
    }
  )
})
