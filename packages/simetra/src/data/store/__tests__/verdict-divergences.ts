import { describe, expect, it } from "vitest"

/*
 * Звіт розбіжностей `main` з цільовою таблицею вердикту — Додаток Б
 * (`docs/superpowers/specs/2026-12-20-write-verdict-divergences.md`). Кожен
 * рядок несе літерали обох боків, а напрям рахується з них: написаний рукою
 * клас міг би назвати послаблення посиленням, і `it.fails` цього не показав би.
 *
 * `divergence` — єдиний спосіб створити тест, що чекає червоного, у файлах
 * блоку; docs-тест тримає це й звіряє номери з таблицею в обидва боки.
 */

/** What is seen of one key after one judged answer. */
export interface Observation {
  /**
   * Stored field → the start epoch of the read that brought its value. The
   * values under `hidden` are listed too: a merge under the mark diverges
   * (Р4, Р5), though nothing of it is visible.
   */
  readonly values: Readonly<Record<string, number>>
  /** `stale.hidden` stands. */
  readonly hidden: boolean
  /** The slot is `removed`. */
  readonly removed: boolean
  /** The caller got the row in its result. */
  readonly answered: boolean
  /** The view owns the key. */
  readonly owned: boolean
  /** The key is queued for the tail re-read. */
  readonly tail: boolean
  /** The epoch of the requirement the view got; `null` — none. */
  readonly required: number | null
}

/** Nothing stored, nothing asked: a case spells only what it is about. */
export const NOTHING_SEEN: Observation = {
  values: {},
  hidden: false,
  removed: false,
  answered: false,
  owned: false,
  tail: false,
  required: null,
}

/** What the target does compared with `main`. */
export type Direction =
  | "посилює"
  /** Стоп: ціль показує, віддає чи приймає більше за `main`. */
  | "послаблює"
  | "живучість"
  /** Стоп: два літерали напряму не дають. */
  | "непорівнянно"

export interface Divergence {
  /** The number of the row in Appendix Б; never reused. */
  readonly n: number
  readonly cell: string
  /** The row of Appendix А.5 that forecast it. */
  readonly forecast: `Р${number}` | "поза прогнозом"
  /** The start epoch of the judged answer. */
  readonly read: number
  readonly main: Observation
  readonly target: Observation
  /** The paths that differ, and no other: `values.title`, `hidden`, … */
  readonly fields: readonly string[]
  readonly closes: "Б1" | "Б2"
}

/** The rows of Appendix Б. The list only shrinks once block Б1 starts. */
export const DIVERGENCES: readonly Divergence[] = []

const fieldsOf = (a: Observation, b: Observation) =>
  [...new Set([...Object.keys(a.values), ...Object.keys(b.values)])].sort()

/** The paths two observations differ in. */
export function differing(main: Observation, target: Observation): string[] {
  const values = fieldsOf(main, target)
    .filter((field) => main.values[field] !== target.values[field])
    .map((field) => `values.${field}`)
  const flags = (
    ["hidden", "removed", "answered", "owned", "tail", "required"] as const
  ).filter((name) => main[name] !== target[name])
  return [...values, ...flags]
}

// Скільки рядок каже людині: «сховано» видає, що рядок є, тож це більше за
// «немає» й за «видалено».
const shown = (o: Observation) =>
  o.removed ? 0 : o.hidden ? 1 : Object.keys(o.values).length > 0 ? 2 : 0

/**
 * The direction of a divergence, computed from the two literals;
 * `undefined` — they do not differ. What the rules do not order is
 * «непорівнянно», never a guess.
 */
export function directionOf(
  row: Pick<Divergence, "read" | "main" | "target">
): Direction | undefined {
  const { read, main, target } = row
  const signs = new Set<Direction>()

  for (const field of fieldsOf(main, target)) {
    const was = main.values[field]
    const will = target.values[field]
    if (was === will) continue
    if (will === undefined) signs.add("посилює")
    else if (was === undefined) signs.add("послаблює")
    // Значення самої відповіді: хто його не взяв, той відкинув відповідь.
    // Саме число епохи напряму не дає: відкинуте значення лишає в записі
    // і новіше (Р1), і старіше (Р2) за нього.
    else if (was === read) signs.add("посилює")
    else if (will === read) signs.add("послаблює")
    else signs.add("непорівнянно")
  }

  if (shown(target) < shown(main)) signs.add("посилює")
  else if (shown(target) > shown(main)) signs.add("послаблює")
  else if (main.hidden !== target.hidden || main.removed !== target.removed)
    signs.add("непорівнянно")

  if (main.answered && !target.answered) signs.add("посилює")
  if (!main.answered && target.answered) signs.add("послаблює")

  if (main.owned && !target.owned) signs.add("живучість")
  if (!main.owned && target.owned) signs.add("непорівнянно")

  // Читання, якого ціль уже не ставить, зайве лише тоді, коли ключ показує
  // саме цю відповідь; інакше рядок лишився б схованим чи старим назавжди.
  const refreshed =
    shown(target) === 2 && Object.values(target.values).includes(read)
  const lost =
    (main.tail && !target.tail) ||
    (main.required !== null && target.required === null)
  if (lost && !refreshed) signs.add("непорівнянно")
  else if (main.tail !== target.tail || main.required !== target.required)
    signs.add("живучість")

  if (signs.has("непорівнянно")) return "непорівнянно"
  if (signs.has("послаблює"))
    return signs.has("посилює") ? "непорівнянно" : "послаблює"
  return signs.has("посилює")
    ? "посилює"
    : signs.has("живучість")
      ? "живучість"
      : undefined
}

/** What is wrong with the literals of one row; empty — nothing. */
export function judgeRow(row: Divergence): string[] {
  const out: string[] = []
  const direction = directionOf(row)
  if (direction === undefined) out.push(`${row.n}: the literals do not differ`)
  if (direction === "послаблює" || direction === "непорівнянно")
    out.push(`${row.n}: ${direction} — a stop, a line to the architect`)
  const real = differing(row.main, row.target)
  if (real.join() !== [...row.fields].join())
    out.push(`${row.n}: fields ${row.fields.join()} != ${real.join()}`)
  return out
}

/** `main` shows exactly the recorded literal and differs exactly in `fields`. */
export function expectRecorded(
  row: Divergence,
  expected: Observation,
  got: Observation
) {
  // Ціль клітинки й ціль рядка — одне: інакше клас рахувався б не з неї.
  expect(expected).toEqual(row.target)
  expect(got).toEqual(row.main)
  expect(differing(got, expected)).toEqual(row.fields)
}

/**
 * The body of the test that waits for red. Only the final assertion may
 * throw: a failed preparation would look like the awaited failure, so it
 * returns and the test turns red as unexpectedly green.
 */
export async function expectTarget(
  row: Divergence,
  observe: () => Observation | Promise<Observation>
) {
  let got: Observation
  try {
    got = await observe()
  } catch {
    return
  }
  expect(got).toEqual(row.target)
}

/**
 * Registers a cell where `main` differs from the target: an ordinary test of
 * what `main` does and an `it.fails` of the target, both named by the row.
 * `n` is written as a literal: the docs test reads it from the source.
 */
export function divergence(
  n: number,
  title: string,
  cell: {
    /** The expectation of the cell in the data of the oracle. */
    readonly expected: Observation
    readonly observe: () => Observation | Promise<Observation>
  }
) {
  const row = DIVERGENCES.find((r) => r.n === n)
  if (row === undefined)
    throw new Error(`the list of divergences has no row ${n}`)
  describe(`divergence ${n} (${row.forecast}): ${title}`, () => {
    it("main shows the recorded observation", async () => {
      expectRecorded(row, cell.expected, await cell.observe())
    })
    it.fails(`the target, closed by ${row.closes}`, () =>
      expectTarget(row, cell.observe)
    )
  })
}
