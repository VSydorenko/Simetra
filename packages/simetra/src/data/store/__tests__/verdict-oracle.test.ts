import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { pairId } from "../epoch"
import { K1, OBJECT, S, harness, row } from "./store-support"
import {
  DIVERGENCES,
  differing,
  divergentCell,
  seen,
  type Observation,
} from "./verdict-divergences"
import { CELLS, axesOf, titleOf, verdictOf, type Cell } from "./verdict-oracle"

/*
 * Оракул вердикту (спека вердикту §6.1): кожен рядок таблиці А.2 на справжніх
 * сховищах. Причину порівнює блок #954, коли адаптер почне її віддавати.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the target table А.2", () => {
  const judged = { values: 0, lines: 0, marks: 0 }

  // Рядки, у яких `main` сам показує значення, старше за позначку; решта
  // розбіжностей видимості не порушує. Блок #954 знімає їх разом з рядками.
  const LEAKS: readonly unknown[] = [1, 2, 7, 13]

  async function observe(cell: Cell) {
    const got = await verdictOf(cell)
    const { verdict, since } = cell
    if (since !== undefined) expect(got.evidence).toBe(since)
    if (got.verdict !== undefined)
      expect([got.verdict, got.since]).toEqual([verdict, since])
    if (!LEAKS.includes(cell.divergence))
      expect(got.journal.violations).toEqual([])
    const { counts, marks } = got.journal
    judged.values += counts.values
    judged.lines += counts.lines
    judged.marks += marks.length
    return got
  }

  for (const cell of CELLS) {
    const title = titleOf(cell)
    const { divergence, sees: expected } = cell
    if (divergence !== undefined) {
      const once = async () => {
        const { read, seen } = await observe(cell)
        return { read, seen }
      }
      divergentCell({ divergence, title, expected, observe: once })
    } else
      it(title, async () => {
        const { seen } = await observe(cell)
        expect(seen).toEqual(expected)
      })
  }

  afterAll(() => {
    // Журнал, який нічого не судив, порушень не знайшов би.
    for (const count of Object.values(judged)) expect(count).toBeGreaterThan(0)
  })
})

describe("the data of the table", () => {
  /** The axes that differ in a twin, by the reason of the refusal. */
  const AXES: Record<string, readonly string[]> = {
    buried: ["marks"],
    unproven: ["marks"],
    denied: ["marks"],
    marked: ["marks"],
    "moved-into-marked": ["marks"],
    "absent-newer": ["entry"],
    "hidden-newer": ["entry"],
    slot: ["entry"],
    "marker-absent": ["entry"],
    "marker-hidden": ["entry"],
    "marker-mismatch": ["copy", "entry"],
    moved: ["pair"],
    epoch: ["epoch"],
    "older-version": ["version"],
    "owner-version": ["epoch"],
    "null-epoch-repeat": ["epoch"],
  }
  const differ = (a: Cell, b: Cell) => {
    const [x, y] = [axesOf(a), axesOf(b)]
    const names = new Set([...Object.keys(x), ...Object.keys(y)])
    return [...names].filter((name) => String(x[name]) !== String(y[name]))
  }

  /** No twin: another rule gives the same outcome without the reason. */
  const ABSORBED: Record<string, string> = {
    "read; EH<R; DP; pair T; version lower":
      "a denied move of a hidden row leaves it as it is too",
    "read; live; HM; epoch null":
      "the first null answer keeps the values and queues the tail too",
    "write-back; live; P:T; pair T": "a move is skipped without a mark too",
    "write-back; live; P:T; pair T; unowned true":
      "a move is skipped without a mark too",
  }

  it("every refusal has a twin: only its reason differs, and so does the outcome", () => {
    const refused = CELLS.filter(({ verdict }) =>
      /^(reject|hide|skipped|unchanged) /.test(verdict)
    )
    const onMain = ({ divergence, sees }: Cell) =>
      DIVERGENCES.find(({ n }) => n === divergence)?.main ?? sees
    const same = (a: Observation, b: Observation) => !differing(a, b).length
    const alone = refused.filter((cell) => {
      const axes = AXES[cell.verdict.split(" ")[1]!] ?? []
      return !CELLS.some((twin) => {
        const [axis = "", ...more] = differ(cell, twin)
        if (more.length > 0 || !axes.includes(axis)) return false
        if (same(cell.sees, twin.sees)) return false
        // Зелена на `main` клітинка має й там інший наслідок, ніж двійник.
        const green = cell.divergence === undefined
        return !green || !same(cell.sees, onMain(twin))
      })
    })
    expect(refused.length).toBeGreaterThan(0)
    expect(alone.map(titleOf).sort()).toEqual(Object.keys(ABSORBED).sort())
  })

  it("names every combination once and the epoch of its evidence", () => {
    const titles = CELLS.map(titleOf)
    expect(titles.filter((t, i) => titles.indexOf(t) !== i)).toEqual([])
    const undated = CELLS.filter(
      ({ verdict, marks, since }) =>
        (verdict === "reject absent-newer" ||
          (verdict === "reject buried" && marks.includes("K"))) !==
        (since !== undefined)
    )
    expect(undated.map(titleOf)).toEqual([])
  })

  const ENTRIES = ["none", "live", "EH<R", "EH>R", "RS<R", "RS=R", "RS>R"]
  const MARKS = ["K", "P:S", "HM", "HZ:K", "HZ:S", "P:T", "HZ:T", "DP", "DP<R"]
  const OWN = MARKS.slice(0, 5)
  const INCOMING = MARKS.slice(5)
  /** Combinations without a cell: absorbed by another rule or unreachable. */
  const ABSENT: readonly [
    kind: RegExp,
    entry: RegExp,
    marks: string[],
    why: string,
  ][] = [
    [/^read/, /none/, ["P:T", "HZ:T"], "without a row S and T are both P_i"],
    [/^read/, /RS=R/, MARKS, "judged as RS<R"],
    [/^read/, /RS>R/, MARKS, "absent-newer rejects without a mark"],
    [/^read/, /RS<R/, ["K"], "unreachable: `purgeKeys` drops the slot"],
    [/^read/, /EH<R/, ["K", "P:S"], "unreachable: a purge drops the row"],
    [/^read/, /EH<R/, ["HM", "HZ:K", "HZ:S"], "a hide newer than R is EH>R"],
    [/^read/, /EH<R/, ["HZ:T"], "judged as of a live row"],
    [
      /^read/,
      /EH>R/,
      [...OWN, "HZ:T", "DP", "DP<R"],
      "EH>R rejects any answer",
    ],
    [/marker/, /RS=R/, ["", ...MARKS], "a slot is a mismatch at any epoch"],
    [/marker/, /RS[<>]R/, MARKS, "a slot is a mismatch without a mark"],
    [/marker/, /none|live/, INCOMING, "a marker carries the stored pair"],
    [/marker/, /EH/, MARKS, "an accepted marker is judged as `read`"],
    [/write-back$/, /RS=R/, ["", ...MARKS], "a slot of any epoch skips"],
    [/write-back$/, /EH|RS[<>]/, MARKS, "a slot or EH skips without a mark"],
    [
      /write-back$/,
      /live/,
      ["HZ:T", "DP", "DP<R"],
      "a move skips without a mark",
    ],
    [
      /write-back/,
      /none/,
      ["P:T", "HZ:T"],
      "without a row S and T are both P_i",
    ],
    [
      /write-back-new/,
      /EH|RS/,
      ["", ...MARKS],
      "over a row it is `write-back`",
    ],
    [/write-back-new/, /live/, MARKS, "over a row it is `write-back`"],
    [/journal/, /EH|RS/, ["", ...MARKS], "the journal does not read the row"],
    [
      /journal/,
      /none/,
      ["HZ:T"],
      "an unknown scope asks `lastPairBurial` alone",
    ],
    [/journal/, /live/, ["P:T", "HZ:T"], "the write-back judges P_i"],
    [
      /journal/,
      /none|live/,
      ["DP", "DP<R"],
      "the pair is judged as in `write-back`",
    ],
    [/absence/, /none/, MARKS, "the new tombstone is newer than any mark"],
    [/absence/, /live|R/, INCOMING, "an absence has no pair of its own"],
    [
      /absence/,
      /EH|RS/,
      OWN,
      "only a newer tombstone is asked, as of a live row",
    ],
    [/section/, /none/, ["DP<R"], "an unknown scope names no pair"],
    [/section/, /RS=R/, ["", ...MARKS], "a slot of any epoch rejects"],
    [/section/, /EH>R|RS[<>]/, MARKS, "the header rejects without a mark"],
    [/section/, /EH<R/, MARKS, "judged as of a live header"],
    [/restore/, /none/, INCOMING, "the hydration is newer than any mark"],
    [/restore/, /live|R/, ["", ...MARKS], "the hydration writes a new slot"],
  ]

  it("has a cell or one reason for every kind, entry and mark", () => {
    const kinds = [...new Set(CELLS.map(({ kind }) => kind))]
    const used = new Set<unknown>()
    const wrong: string[] = []
    for (const kind of kinds)
      for (const entry of ENTRIES)
        for (const mark of ["", ...MARKS]) {
          const cells = CELLS.filter(
            (c) =>
              c.kind === kind && c.entry === entry && String(c.marks) === mark
          )
          const why = ABSENT.filter(
            ([k, e, marks]) =>
              k.test(kind) && e.test(entry) && marks.includes(mark)
          )
          for (const rule of why) used.add(rule)
          if (cells.length > 0 !== (why.length === 0) || why.length > 1)
            wrong.push(
              `${kind} ${entry} ${mark}: ${cells.length} ${why.length}`
            )
        }
    expect(wrong).toEqual([])
    expect(ABSENT.filter((rule) => !used.has(rule))).toEqual([])
  })
})

describe("beyond the observation of a cell", () => {
  it("HM and HZ together: one hidden mark, `hiddenAt` is its epoch", async () => {
    const marks = ["HM", "HZ:K"] as const
    const { after } = await verdictOf({ kind: "read", entry: "none", marks })
    expect(after!.stale.hidden!.epoch).toBeGreaterThan(20)
    expect(after!.hiddenAt).toBe(after!.stale.hidden!.epoch)
  })

  // Старший доказ епохи слота не зсуває, свіжий ставить нову позначку.
  it.each([
    ["RS<R", { proof: 20, epoch: 25 }],
    ["RS=R", { proof: 20, epoch: 25 }],
    ["RS>R", { proof: 44, epoch: 45 }],
  ] as const)("a repeated absence over %s", async (entry, slot) => {
    const { after } = await verdictOf({ kind: "absence", entry, marks: [] })
    expect(after!.removed).toMatchObject(slot)
  })
})

// Р21: епоха — `number`, а кошик горизонту на `main` тримає лише 32 біти.
divergentCell({
  divergence: 19,
  title: "a pair tombstone evicted at an epoch over 2 ** 32",
  expected: seen({ values: { title: 4294967297 }, hidden: true, tail: true }),
  observe() {
    const read = 2 ** 32 + 1
    const { session, store, write } = harness({ limits: { tombstonesMax: 1 } })
    session.epochs.bury(pairId(OBJECT, S), read + 8)
    session.epochs.bury(pairId("Catalog.Other", S))
    const tail = write((scope) => {
      store.put(scope, row(K1, 1, { title: read }), read, true)
      return store.drainTail().includes(K1)
    })
    const { row: kept, stale } = store.get(K1)!
    const values = { title: kept!.values.title as number }
    return { read, seen: seen({ values, hidden: !!stale.hidden, tail }) }
  },
})
