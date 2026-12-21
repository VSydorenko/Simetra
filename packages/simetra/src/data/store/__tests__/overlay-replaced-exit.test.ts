import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mutationStatus } from "../mutation-status"
import type { Mutation } from "../types"
import {
  TASK,
  key,
  mutationOf,
  settle,
  watch,
  type AnyRowMutation,
} from "./core-support"
import {
  K,
  harness,
  mounted,
  rowOf,
  shown,
  type Harness,
} from "./overlay-harness"

/*
 * Вихід `replaced` торкається рядка, як кожен вихід запису з черги ключа, а
 * спроба, що його заміняє, торкається того самого рядка в тому самому
 * `commit`. Хост має бачити одне сповіщення й один кадр: рядок одразу з новою
 * мутацією, без проміжного кадру без мутації. Рядки таблиці — усі закінчення
 * старту, до яких доходить заміна.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const BUSY = { code: "command.busy", fate: "not_applied" } as const
const LINE = key(901)

/** Таймер планувальника ТЧ і відповіді фейка — кілька кругів. */
const pump = async () => {
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(0)
    await settle()
  }
}

interface Case {
  readonly name: string
  readonly refused: (h: Harness, version: number) => Mutation
  readonly replacing: (h: Harness, version: number) => Mutation
  readonly state: AnyRowMutation["state"]
}

const update =
  (title: string, base?: string): Case["refused"] =>
  (h, version) =>
    h.core.update(
      TASK,
      K,
      { title },
      {
        expectedVersion: version,
        ...(base === undefined ? {} : { baseValues: { title: base } }),
      }
    )
const mark: Case["refused"] = (h, version) =>
  h.core.markDeletion(TASK, K, true, { expectedVersion: version })
const addLine =
  (qty: number): Case["refused"] =>
  (h) =>
    h.core.addLine(TASK, K, "lines", LINE, { qty })

const cases: readonly Case[] = [
  {
    name: "an update that starts",
    refused: update("a"),
    replacing: update("b"),
    state: "pending",
  },
  {
    name: "an update refused by its diverged base",
    refused: update("a"),
    replacing: update("b", "not shown"),
    state: "conflict",
  },
  { name: "a markDeletion", refused: mark, replacing: mark, state: "pending" },
  {
    name: "a line delta that waits for its section",
    refused: addLine(1),
    replacing: addLine(2),
    state: "pending",
  },
]

describe("a mutation that replaces a refusal is one frame of the row", () => {
  it.each(cases)("$name", async ({ refused, replacing, state }) => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    watch(
      h.core.view({ kind: "section", object: TASK, owner: K, section: "lines" })
    )
    await pump()
    h.port.refuse = BUSY
    const first = refused(h, version)
    await pump()
    expect((await first.settled).ok).toBe(false)
    const before = shown(rowOf(card))
    expect(mutationOf(before)).toMatchObject({ id: first.id, state: "failed" })
    expect(h.inspect.mutations()).toHaveLength(1)

    // Утриманий `run`: кадр нижче — рівно кадр виклику, без його відповіді.
    h.port.hold = true
    seen.seen.length = 0
    const second = replacing(h, version)
    expect(seen.seen).toHaveLength(1)
    const after = shown(seen.seen[0]!.rows[0]!)
    expect(mutationOf(after)).toMatchObject({ id: second.id, state })
    // Стан рядка — стан його мутації; підтверджене заміна не чіпає.
    expect(after).toMatchObject({
      state,
      version: before.version,
      values: before.values,
    })
    // Замінений запис вийшов: у журналі лише новий.
    expect(h.inspect.mutations().map((m) => m.id)).toEqual([second.id])
    // Заміна — дія користувача над відмовою: її стан термінальний.
    expect(mutationStatus(first)).toMatchObject({
      state: "settled",
      result: { ok: false, error: BUSY },
    })
    expect(h.inspect.violations()).toEqual([])

    h.port.refuse = undefined
    await pump()
    h.port.release()
    await pump()
    await second.settled
  })
})
