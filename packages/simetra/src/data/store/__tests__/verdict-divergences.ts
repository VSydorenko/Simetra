import { describe, expect, it } from "vitest"

/*
 * Звіт розбіжностей `main` з цільовою таблицею вердикту — Додаток Б спеки
 * (`2026-12-20-write-verdict-divergences.md`). Клас рахується з літералів обох
 * боків: написаний рукою міг би назвати послаблення посиленням.
 */

/** What is seen of one key after one judged answer. */
export interface Observation {
  /** Stored field, shown or hidden → the start epoch of the read that brought it. */
  readonly values: Readonly<Record<string, number>>
  readonly hidden: boolean
  readonly removed: boolean
  /** The caller got the row in its result. */
  readonly answered: boolean
  readonly owned: boolean
  /** The key is queued for the tail re-read. */
  readonly tail: boolean
  /** The epoch of the requirement of the view. */
  readonly required: number | null
  /** The view offers rows that its composition does not show. */
  readonly hasNewRows: boolean
  /** The row waits for a version of a signal and is re-read after a pause. */
  readonly minVersion: boolean
}

/** What a cell saw and the start epoch of the answer it gave the store. */
export type Observed = { readonly read: number; readonly seen: Observation }
type Observe = () => Observed | Promise<Observed>

/** An observation that spells only what the case is about. */
export const seen = (over: Partial<Observation>): Observation => ({
  values: {},
  hidden: false,
  removed: false,
  answered: false,
  owned: false,
  tail: false,
  required: null,
  hasNewRows: false,
  minVersion: false,
  ...over,
})

export interface Divergence {
  /** The number of the row in Appendix Б; never reused. */
  readonly n: number
  /** The row of Appendix А.5 that forecast it. */
  readonly forecast: `Р${number}` | "поза прогнозом"
  readonly read: number
  readonly main: Observation
  readonly target: Observation
  readonly closes: "Б1" | "Б2"
}

/** The rows of Appendix Б. The list only shrinks once block Б1 starts. */
export const DIVERGENCES: readonly Divergence[] = [
  {
    n: 1,
    forecast: "Р1",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 40 }, tail: true }),
    closes: "Б1",
  },
  {
    n: 2,
    forecast: "Р2",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 40 }, tail: true }),
    closes: "Б1",
  },
  {
    n: 3,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ values: { title: 40 } }),
    target: seen({ values: { title: 40 }, tail: true }),
    closes: "Б1",
  },
  {
    n: 4,
    forecast: "Р3",
    read: 20,
    main: seen({ values: { title: 40 }, tail: true }),
    target: seen({ values: { title: 40 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 5,
    forecast: "Р4",
    read: 20,
    main: seen({ values: { title: 20 }, hidden: true }),
    target: seen({ values: { title: 40 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 6,
    forecast: "Р5",
    read: 20,
    main: seen({ values: { title: 20 }, hidden: true, tail: true }),
    target: seen({ values: { title: 40 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 7,
    forecast: "Р6",
    read: 20,
    main: seen({ values: { title: 20 }, answered: true }),
    target: seen({ values: { title: 40 }, tail: true }),
    closes: "Б1",
  },
  {
    n: 12,
    forecast: "Р8",
    read: 20,
    main: seen({ answered: true }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 13,
    forecast: "Р9",
    read: 20,
    main: seen({ values: { lines: 20 } }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 14,
    forecast: "Р25",
    read: 20,
    main: seen({ values: { title: 20 }, hidden: true }),
    target: seen({ removed: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 15,
    forecast: "Р25",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ removed: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 16,
    forecast: "Р25",
    read: 20,
    main: seen({ values: { title: 20 }, hidden: true, tail: true }),
    target: seen({ removed: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 17,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ removed: true }),
    target: seen({ removed: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 18,
    forecast: "Р20",
    read: 20,
    main: seen({ values: { title: 20, notes: 10 } }),
    target: seen({ values: { title: 20 } }),
    closes: "Б1",
  },
  {
    n: 19,
    forecast: "Р21",
    read: 4294967297,
    main: seen({ values: { title: 4294967297 } }),
    target: seen({ values: { title: 4294967297 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 20,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 21,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ removed: true }),
    closes: "Б1",
  },
  {
    n: 22,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 40 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 23,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 10 }, hidden: true }),
    closes: "Б1",
  },
  {
    n: 24,
    forecast: "Р23",
    read: 20,
    main: seen({ answered: true }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 25,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 20 }, answered: true }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 26,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { lines: 20 } }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 27,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ values: { title: 40 }, hidden: true, tail: true }),
    target: seen({ values: { title: 40 } }),
    closes: "Б1",
  },
  {
    n: 28,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ values: { title: 10 }, hidden: true, tail: true }),
    target: seen({ values: { title: 10 }, hidden: true }),
    closes: "Б1",
  },
  {
    n: 29,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ values: { title: 40 }, hidden: true, tail: true }),
    target: seen({ values: { title: 40 }, tail: true }),
    closes: "Б1",
  },
  {
    n: 30,
    forecast: "Р2",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 10 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 31,
    forecast: "Р1",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 10 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 32,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ values: { title: 10 }, hidden: true }),
    target: seen({ values: { title: 10 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 33,
    forecast: "Р5",
    read: 20,
    main: seen({ values: { title: 20 }, hidden: true, tail: true }),
    target: seen({ values: { title: 10 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 34,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ values: { title: 40 }, hidden: true }),
    target: seen({ values: { title: 40 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 35,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 40 }, tail: true }),
    target: seen({ values: { title: 40 }, hidden: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 36,
    forecast: "Р12",
    read: 20,
    main: seen({ removed: true, owned: true, values: { target: 20 } }),
    target: seen({ removed: true, owned: true }),
    closes: "Б2",
  },
  {
    n: 37,
    forecast: "Р12",
    read: 20,
    main: seen({ removed: true, owned: true, values: { target: 20 } }),
    target: seen({ removed: true, owned: true, values: { target: 10 } }),
    closes: "Б2",
  },
  {
    n: 38,
    forecast: "Р15",
    read: 20,
    main: seen({}),
    target: seen({ required: 25 }),
    closes: "Б2",
  },
  {
    n: 39,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 20, target: 20 }, owned: true }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 40,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 20 }, owned: true }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 41,
    forecast: "Р17",
    read: 20,
    main: seen({ hasNewRows: true }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 42,
    forecast: "Р15",
    read: 20,
    main: seen({ removed: true, owned: true, required: 45 }),
    target: seen({ removed: true, owned: true }),
    closes: "Б2",
  },
  {
    n: 43,
    forecast: "Р18",
    read: 20,
    main: seen({ required: 30 }),
    target: seen({ required: 25 }),
    closes: "Б1",
  },
  {
    n: 44,
    forecast: "Р18",
    read: 27,
    main: seen({ values: { title: 27 }, owned: true, required: 30 }),
    target: seen({ values: { title: 27 }, owned: true }),
    closes: "Б1",
  },
  {
    n: 45,
    forecast: "Р11",
    read: 50,
    main: seen({ removed: true, owned: true, answered: true }),
    target: seen({ removed: true, owned: true }),
    closes: "Б2",
  },
  {
    n: 46,
    forecast: "Р11",
    read: 50,
    main: seen({
      values: { title: 40 },
      hidden: true,
      owned: true,
      answered: true,
    }),
    target: seen({ values: { title: 40 }, hidden: true, owned: true }),
    closes: "Б2",
  },
  {
    n: 47,
    forecast: "Р11",
    read: 50,
    main: seen({ answered: true }),
    target: seen({}),
    closes: "Б2",
  },
  {
    n: 48,
    forecast: "поза прогнозом",
    read: 20,
    main: seen({ hasNewRows: true }),
    target: seen({}),
    closes: "Б1",
  },
  {
    n: 49,
    forecast: "Р10",
    read: 20,
    main: seen({ removed: true, minVersion: true }),
    target: seen({ removed: true, tail: true }),
    closes: "Б1",
  },
  {
    n: 50,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 40 }, answered: true }),
    target: seen({ values: { title: 40 } }),
    closes: "Б1",
  },
  {
    n: 51,
    forecast: "Р23",
    read: 20,
    main: seen({ values: { title: 10 }, hidden: true, answered: true }),
    target: seen({ values: { title: 10 }, hidden: true }),
    closes: "Б1",
  },
  {
    n: 52,
    forecast: "Р1",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 10 }, tail: true }),
    closes: "Б1",
  },
  {
    n: 53,
    forecast: "Р2",
    read: 20,
    main: seen({ values: { title: 20 } }),
    target: seen({ values: { title: 10 }, tail: true }),
    closes: "Б1",
  },
]

const fieldsOf = (a: Observation, b: Observation) =>
  [...new Set([...Object.keys(a.values), ...Object.keys(b.values)])].sort()

/** The paths two observations differ in: `values.title`, `hidden`, … */
export const differing = (main: Observation, target: Observation) => [
  ...fieldsOf(main, target)
    .filter((field) => main.values[field] !== target.values[field])
    .map((field) => `values.${field}`),
  ...(
    [
      ...(["hidden", "removed", "answered", "owned", "tail"] as const),
      ...(["required", "hasNewRows", "minVersion"] as const),
    ] as const
  ).filter((name) => main[name] !== target[name]),
]

// Скільки рядок каже людині: «сховано» видає, що рядок є, тож це більше за
// «немає» й за «видалено».
const shown = (o: Observation) =>
  o.removed ? 0 : o.hidden ? 1 : Object.keys(o.values).length > 0 ? 2 : 0

type Direction = "непорівнянно" | "послаблює" | "посилює" | "живучість"

/** What the target does compared with `main`; none — nothing it can order. */
export function directionOf(row: Pick<Divergence, "read" | "main" | "target">) {
  const { read, main, target } = row
  const signs = new Set<Direction>()
  for (const field of fieldsOf(main, target)) {
    const was = main.values[field]
    const will = target.values[field]
    if (was === will) continue
    // Знак дає значення самої відповіді: хто його не взяв, той її відкинув.
    // Відкинута лишає в записі й новіше значення (Р1), і старіше (Р2).
    if (will === undefined || was === read) signs.add("посилює")
    else if (was === undefined || will === read) signs.add("послаблює")
    else signs.add("непорівнянно")
  }
  if (shown(target) < shown(main)) signs.add("посилює")
  else if (shown(target) > shown(main)) signs.add("послаблює")
  else if (main.removed !== target.removed) signs.add("непорівнянно")
  if (main.answered !== target.answered)
    signs.add(main.answered ? "посилює" : "послаблює")
  // Підказка каже, що рядок існує (А.2, «Підказки»).
  if (main.hasNewRows !== target.hasNewRows)
    signs.add(main.hasNewRows ? "посилює" : "послаблює")
  if (main.owned !== target.owned)
    signs.add(main.owned ? "живучість" : "непорівнянно")

  // Вимогу, не новішу за читання, воно вже виконало: перечитування з неї немає.
  const asked = ({ required }: Observation) => Math.max(required ?? read, read)
  // Зняте перечитування зайве лише тоді, коли відповідь оновила рядок цілком;
  // інакше він лишився б схованим чи старим назавжди.
  const refreshed =
    shown(target) === 2 &&
    fieldsOf(main, target).every((field) => target.values[field] === read)
  const lost = main.tail > target.tail || asked(main) > asked(target)
  if (lost && !refreshed) signs.add("непорівнянно")
  else if (main.tail !== target.tail || asked(main) !== asked(target))
    signs.add("живучість")

  // Версію показаного рядка чекає й людина («застарілий»); без показаного
  // дочитування з паузою заступає негайний хвіст.
  if (main.minVersion !== target.minVersion) {
    const replaced = main.minVersion && target.tail && shown(target) === 0
    signs.add(replaced ? "живучість" : "непорівнянно")
  }

  const order = ["непорівнянно", "послаблює", "посилює", "живучість"] as const
  const mixed = signs.has("посилює") && signs.has("послаблює")
  return mixed ? "непорівнянно" : order.find((sign) => signs.has(sign))
}

/** `main` shows exactly the recorded literal; the row is of this very cell. */
export function expectRecorded(
  { target, read, main }: Divergence,
  expected: Observation,
  got: Observed
) {
  expect({ expected, ...got }).toEqual({ expected: target, read, seen: main })
}

/** A failed preparation is not the awaited red: it returns, and the test is red. */
export async function expectTarget(row: Divergence, observe: Observe) {
  const got = await (async () => observe())().catch(() => undefined)
  if (got !== undefined) expect(got.seen).toEqual(row.target)
}

export interface DivergentCell {
  /** The number of the row, a literal: the docs test reads it. */
  readonly divergence: number
  readonly title: string
  /** The expectation in the data of the oracle. */
  readonly expected: Observation
  readonly observe: Observe
}

/** The only way to wait for red in the files of the block. */
export function divergentCell(cell: DivergentCell) {
  const row = DIVERGENCES.find((r) => r.n === cell.divergence)
  if (row === undefined) throw new Error(`no divergence ${cell.divergence}`)
  describe(`divergence ${row.n} (${row.forecast}): ${cell.title}`, () => {
    it("main shows the recorded observation", async () => {
      expectRecorded(row, cell.expected, await cell.observe())
    })
    it.fails(`the target, closed by ${row.closes}`, () =>
      expectTarget(row, cell.observe)
    )
  })
}
