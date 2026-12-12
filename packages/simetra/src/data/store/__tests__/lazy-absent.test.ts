import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SourceAdapter } from "simetra/model"
import type { ViewSpec } from "../types"
import { TASK, key, seed, setup, settle, watch } from "./core-support"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const CAP = 40
const LIMIT = 5
const card: ViewSpec = { kind: "card", object: TASK, key: key(1) }

/** Адаптер, чия відповідь картки не несе `notes` зовсім (ключа немає). */
function stripped(
  base: SourceAdapter,
  counter: { cards: number },
  mode: "absent" | "null" = "absent"
) {
  const adapter: SourceAdapter = {
    capabilities: base.capabilities,
    read: async (items) => {
      const result = await base.read(items)
      return {
        ...result,
        items: result.items.map((item, i) => {
          if (!item.ok || !("rows" in item.value)) return item
          const req = items[i]
          if (req === undefined || req.type !== "query" || !("id" in req.query))
            return item
          counter.cards++
          // Обрив замість зависання worker-а, якщо цикл без межі.
          if (counter.cards > CAP) throw new Error("card re-read without bound")
          return {
            ...item,
            value: {
              ...item.value,
              rows: item.value.rows.map((row) => {
                if (typeof row === "number") return row
                const rest = Object.fromEntries(
                  Object.entries(row).filter(([name]) => name !== "notes")
                )
                return mode === "null" ? { ...rest, notes: null } : rest
              }),
            },
          }
        }),
      }
    },
  }
  return adapter
}

const errorOf = (core: ReturnType<typeof setup>["core"]) =>
  core.view(card).getSnapshot().error

describe("a card answer without a lazy field (#640)", () => {
  it("non-hydrated core: finite reads and a visible error naming the object and the field", async () => {
    const counter = { cards: 0 }
    const { core, fake } = setup({
      adapter: (f) => stripped(f.adapter, counter),
    })
    seed(fake, 1, 2)
    watch(core.view(card))
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(counter.cards).toBeLessThanOrEqual(LIMIT)
    expect(errorOf(core)).toMatchObject({
      code: "command.internal",
      object: { name: "Task" },
      detail: expect.stringContaining("notes"),
    })
    expect(core.view(card).getSnapshot().rows).toEqual([])
  })

  it("positive control: the lazy key present as null is a normal answer", async () => {
    const counter = { cards: 0 }
    const { core, fake } = setup({
      adapter: (f) => stripped(f.adapter, counter, "null"),
    })
    seed(fake, 1, 2)
    watch(core.view(card))
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(counter.cards).toBe(1)
    expect(errorOf(core)).toBeUndefined()
    expect(core.view(card).getSnapshot().rows[0]).toMatchObject({
      values: { notes: null },
    })
  })
})
