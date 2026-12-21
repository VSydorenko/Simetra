import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mutationStatus } from "../mutation-status"
import type { Mutation } from "../types"
import {
  TASK,
  key,
  mutationOf,
  seed,
  settle,
  watch,
  type AnyRowMutation,
} from "./core-support"
import {
  K,
  harness,
  holdReads,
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
  /** The view that holds the row; a `full` one reads no lazy field. */
  readonly view: "card" | "full"
  readonly refused: (h: Harness, version: number) => Mutation
  readonly replacing: (h: Harness, version: number) => Mutation
  readonly state: AnyRowMutation["state"]
  /** The `run`s the start sends while the reads are held. */
  readonly runs: number
}

/** A `full` view of the seeded task: its row has no lazy `notes`. */
async function listed(h: Harness) {
  seed(h.fake, 1, 1)
  const card = h.core.view({ kind: "full", object: TASK })
  const seen = watch(card)
  await pump()
  return { card, seen, version: shown(rowOf(card)).version }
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
const notes =
  (value: string, base?: string): Case["refused"] =>
  (h, version) =>
    h.core.update(
      TASK,
      K,
      { notes: value },
      {
        expectedVersion: version,
        ...(base === undefined ? {} : { baseValues: { notes: base } }),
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
    view: "card",
    refused: update("a"),
    replacing: update("b"),
    state: "pending",
    runs: 1,
  },
  {
    name: "an update refused by its diverged base",
    view: "card",
    refused: update("a"),
    replacing: update("b", "not shown"),
    state: "conflict",
    runs: 0,
  },
  {
    // Лінивого `notes` список не читав: клітинку спершу звіряє перечитування.
    name: "an update that re-reads its unchecked cell",
    view: "full",
    refused: notes("a"),
    replacing: notes("b", "body 1"),
    state: "pending",
    runs: 0,
  },
  {
    name: "a markDeletion",
    view: "card",
    refused: mark,
    replacing: mark,
    state: "pending",
    runs: 1,
  },
  {
    name: "a line delta that waits for its section",
    view: "card",
    refused: addLine(1),
    replacing: addLine(2),
    state: "pending",
    runs: 0,
  },
]

describe("a mutation that replaces a refusal is one frame of the row", () => {
  it.each(cases)("$name", async ({ view, refused, replacing, state, runs }) => {
    const h = harness()
    const { card, seen, version } = await (view === "card"
      ? mounted(h)
      : listed(h))
    // ТЧ читає й шапку з лінивими полями: для вигляду списку її не тримаємо.
    if (view === "card")
      watch(
        h.core.view({
          kind: "section",
          object: TASK,
          owner: K,
          section: "lines",
        })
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
    holdReads(h.fake)
    const sent = h.port.runs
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

    // Закінчення старту: чи пішов `run`, поки читання утримано.
    await pump()
    expect(h.port.runs - sent).toBe(runs)

    h.port.refuse = undefined
    h.fake.hold = undefined
    while (h.fake.pending.length > 0) h.fake.take(0).answer()
    await pump()
    h.port.release()
    await pump()
    await second.settled
  })
})
