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
import {
  CELLS,
  axesOf,
  titleOf,
  verdictOf,
  type Cell,
  type Entry,
  type Input,
  type Kind,
  type MarkName,
} from "./verdict-oracle"

/*
 * Оракул вердикту (спека вердикту §6.1): кожен рядок таблиці А.2 на справжніх
 * сховищах. Причину дає `session.verdict`: її порівнює кожен вид, крім ще не
 * перенесених на вердикт (`NOT_MOVED`).
 */

vi.mock("../session", async (importOriginal) => {
  const real = await importOriginal<typeof import("../session")>()
  const { register } = await import("./verdict-watch")
  return {
    ...real,
    createSession: (...args: Parameters<typeof real.createSession>) => {
      const session = real.createSession(...args)
      register(session)
      return session
    },
  }
})

/** The kinds whose path does not ask the verdict yet; the list only shrinks. */
const NOT_MOVED: ReadonlySet<Kind> = new Set<Kind>([
  ...(["read", "marker", "journal", "restore"] as const),
])

/**
 * `marked` of a cell is the reason of its marks by the order of А.2, computed
 * from the input and not from the answer. An unknown pair is asked by the last
 * burial of any pair, so an evicted tombstone of a pair is still a certain one.
 */
function expectedVerdict({ verdict, marks, pair }: Cell): string {
  const unknown = pair === "unknown"
  const certain = marks.some(
    (mark) =>
      mark === "K" ||
      mark.startsWith("P:") ||
      (unknown && ["HZ:S", "HZ:T", "DP"].includes(mark))
  )
  return verdict.replace(/ marked$/, certain ? " buried" : " unproven")
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the target table А.2", () => {
  const judged = { values: 0, lines: 0, marks: 0 }
  const reasons = new Map<Kind, number>()

  async function observe(cell: Cell) {
    const got = await verdictOf(cell)
    const { kind, since, divergence } = cell
    if (since !== undefined) expect(got.evidence).toBe(since)
    if (NOT_MOVED.has(kind)) expect(got.verdict).toBeUndefined()
    // Поки рядок звіту відкритий, причина цілі ще не настала.
    else if (divergence === undefined) {
      reasons.set(kind, (reasons.get(kind) ?? 0) + 1)
      expect([got.verdict, got.since]).toEqual([expectedVerdict(cell), since])
    }
    // Звільнена клітинка мусить справді порушувати, інакше звільнення зайве.
    if (cell.leaks) expect(got.journal.violations).not.toEqual([])
    else expect(got.journal.violations).toEqual([])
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
    const moved = new Set(CELLS.map(({ kind }) => kind))
    for (const kind of NOT_MOVED) moved.delete(kind)
    expect(new Set(reasons.keys())).toEqual(moved)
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
    "read; RS>R; DP; pair T":
      "on `main` the slot alone refuses it; only the target drops the tail",
    "read; RS>R; DP<R; pair T":
      "on `main` the slot alone refuses it; only the target drops the tail",
    "read; live; HM; epoch null":
      "the first null answer keeps the values and queues the tail too",
    "marker; EH>R; no marks; copy version":
      "a marker over EH>R is refused with any copy",
    "write-back; live; P:T; pair T": "a move is skipped without a mark too",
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
        if (cell.verdict === twin.verdict) return false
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

  const ENTRIES = [
    "none",
    "live",
    "EH<R",
    "EH>R",
    "RS<R",
    "RS=R",
    "RS>R",
  ] as const
  const OWN: MarkName[] = ["K", "P:S", "HM", "HM*", "HZ:K", "HZ:S"]
  const INCOMING: MarkName[] = ["P:T", "HZ:T", "DP", "DP<R"]
  const MARKS = [...OWN, ...INCOMING]
  const ALL = ["", ...MARKS] as const
  /** The marks of a stored row that neither drop it nor raise its EH. */
  const APART: MarkName[] = ["HM*", "HZ:K", "HZ:S"]

  // Поглинуте доводить прогін: `main` дає те саме, що й для названого входу.
  const bare = (c: Input): Input => ({ ...c, marks: [] })
  const as = (entry: Entry) => (c: Input) => ({ ...c, entry })
  const update = (c: Input): Input => {
    return { ...c, kind: "write-back", unowned: true }
  }

  /**
   * Combinations without a cell. Absorbed by another rule — with the input that
   * gives the same; unreachable or judged elsewhere — with the place in the code.
   */
  const ABSENT: readonly (readonly [
    kind: RegExp,
    entry: RegExp,
    marks: readonly (MarkName | "")[],
    why: string,
    like?: (input: Input) => Input,
  ])[] = [
    // Надгробок ключа ставлять `purgeKeys`, `purgeScope` і `disown`, що
    // прибирають запис, та `remove` без запису. Після нього запис пише лише
    // новіше читання, тож і слот чи EH того запису новіші за R.
    [
      /read|absence/,
      /RS[<=]R/,
      ["K"],
      "unreachable: `object-store.ts` drops the row with its key tombstone",
    ],
    [
      /read|marker|write-back|absence|section/,
      /EH<R/,
      ["K"],
      "unreachable: `object-store.ts` drops the row with its key tombstone",
    ],
    [
      /read|marker|write-back|absence|section/,
      /EH<R/,
      ["P:S"],
      "unreachable: `purgeScope` and the pass of a new barrier (`core.ts::replaceRights`) drop the row; the pass that places `buryNarrowed` or `buryObject` raises EH over R (`hideNarrowed`)",
    ],
    [
      /read|marker|write-back|absence|section/,
      /EH<R/,
      ["HM"],
      "unreachable: `hideKeys` raises EH over R",
    ],
    [/^read/, /RS=R/, MARKS.slice(1), "judged as RS<R", as("RS<R")],
    [
      /marker/,
      /none|live|EH<R/,
      INCOMING,
      "a marker carries the stored pair",
      bare,
    ],
    [/marker/, /EH>R|RS[<>]R/, MARKS, "refused without a mark", bare],
    [/marker/, /RS=R/, ALL, "a slot is a mismatch at any epoch", as("RS<R")],
    [
      /write-back$/,
      /live/,
      ["HZ:T", "DP", "DP<R"],
      "a move skips without a mark",
      bare,
    ],
    [
      /write-back$/,
      /EH<R/,
      [...APART, ...INCOMING],
      "EH skips without a mark",
      bare,
    ],
    [
      /write-back$/,
      /EH>R|RS[<>]R/,
      MARKS,
      "EH or a slot skips without a mark",
      bare,
    ],
    [/write-back$/, /RS=R/, ALL, "a slot of any epoch skips", as("RS<R")],
    [/write-back-new/, /live/, MARKS, "over a row it is a write-back", update],
    [
      /write-back-new/,
      /EH<R/,
      ["", ...APART, ...INCOMING],
      "over a row it is a write-back",
      update,
    ],
    [/write-back-new/, /EH>R|RS/, ALL, "over a row it is a write-back", update],
    [/journal/, /EH|RS/, ALL, "`overlay.ts::marked` does not read the row"],
    [
      /journal/,
      /live/,
      ["DP"],
      "the scope of the start is known: its denied pair is judged by the journal alone (`rights-replace.test.ts`)",
    ],
    [
      /absence/,
      /none/,
      MARKS,
      "the new tombstone is newer than any mark",
      bare,
    ],
    [/absence/, /live|R/, INCOMING, "an absence has no pair of its own", bare],
    [/absence/, /EH<R/, APART, "only a tombstone is asked", bare],
    [
      /absence/,
      /EH>R|RS>R/,
      ["HM", ...APART],
      "only a tombstone is asked",
      bare,
    ],
    [
      /absence/,
      /RS[<=]R/,
      ["P:S", "HM", ...APART],
      "the slot stays, its epoch is judged below",
      bare,
    ],
    [
      /section/,
      /EH<R/,
      [...APART, ...INCOMING],
      "judged as of a live header",
      as("live"),
    ],
    [
      /section/,
      /EH>R|RS[<>]R/,
      MARKS,
      "the header rejects without a mark",
      bare,
    ],
    [/section/, /RS=R/, ALL, "a slot of any epoch rejects", as("RS<R")],
    [/restore/, /none/, INCOMING, "the hydration is newer than any mark", bare],
    [
      /restore/,
      /live|R/,
      ALL,
      "unreachable: `ssr.ts::applySnapshot` writes into an empty core",
    ],
  ]

  const KINDS = [...new Set(CELLS.map(({ kind }) => kind))]
  const absorbed = ABSENT.flatMap(([kind, entry, marks, why, like]) => {
    if (like === undefined) return []
    const entries = ENTRIES.filter((e) => entry.test(e))
    const inputs = KINDS.filter((k) => kind.test(k)).flatMap((k) =>
      entries.flatMap((e) =>
        marks.map((mark): Input => {
          const incoming = mark !== "" && INCOMING.includes(mark)
          const more = incoming ? { pair: "T" as const } : {}
          return {
            kind: k,
            entry: e,
            marks: mark === "" ? [] : [mark],
            ...more,
          }
        })
      )
    )
    return inputs.map((input) => {
      return { title: titleOf(input), why, input, like: like(input) }
    })
  })
  it.each(absorbed)("absorbed: $title — $why", async ({ input, like }) => {
    const reference = await verdictOf(like)
    expect((await verdictOf(input)).seen).toEqual(reference.seen)
  })

  it("has a cell or one reason for every kind, entry and mark", () => {
    const used = new Set<unknown>()
    const wrong: string[] = []
    for (const kind of KINDS)
      for (const entry of ENTRIES)
        for (const mark of ALL) {
          const cells = CELLS.filter(
            (c) =>
              // Клітинка без власника не доводить клітинки з власником, а
              // запис у T — клітинки запису в S.
              !c.unowned &&
              c.held === undefined &&
              c.kind === kind &&
              c.entry === entry &&
              String(c.marks) === mark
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
    ["RS<R", [], { proof: 20, epoch: 25 }],
    ["RS=R", [], { proof: 20, epoch: 25 }],
    ["RS>R", [], { proof: 44, epoch: 45 }],
    // Доказ новіший за прийняте значення, але старший за позначку.
    ["RS>R", [], { proof: 44, epoch: 45, divergent: false }, "early"],
    // Надгробок пари, новіший за R, доказу не приймає.
    ["RS<R", ["P:S"], { proof: 14, epoch: 15 }],
  ] as const)("a repeated absence over %s, %s", async (...line) => {
    const [entry, marks, slot, stored] = line
    const input = { kind: "absence", entry, marks } as const
    const { after } = await verdictOf(
      stored === undefined ? input : { ...input, stored }
    )
    expect(after!.removed).toMatchObject(slot)
  })

  // Версії різних епох не порівнянні: таку відповідь судить правило версій, до
  // позначок. Вона нічого не показує, не знімає й слота не оновлює.
  it.each<[Input["kind"], Entry, MarkName, number | undefined]>([
    ["write-back", "live", "HM", undefined],
    ["write-back", "live", "DP", undefined],
    ["write-back", "EH>R", "HM", 45],
    ["write-back", "EH<R", "DP", 15],
    ["write-back", "RS>R", "HM", 45],
    ["write-back", "RS<R", "DP", 15],
    ["write-back", "none", "HM", undefined],
    ["write-back", "none", "DP", undefined],
    ["write-back-new", "none", "HM", undefined],
    ["write-back-new", "none", "DP", undefined],
  ])(
    "%s; %s; %s: an answer of another version epoch",
    async (kind, entry, mark, slot) => {
      const pair = mark === "DP" ? ({ pair: "T" } as const) : {}
      const input = { kind, entry, marks: [mark], ...pair }
      const got = await verdictOf({ ...input, epoch: "other" })
      const { stale, removed, row: kept } = got.after ?? {}
      expect(got.verdict).toBe("skipped epoch")
      expect(got.seen.answered).toBe(false)
      expect((stale?.hidden ?? removed)?.epoch).toBe(slot)
      expect(kept?.values.title).toBe(
        { live: 40, "EH>R": 40, "EH<R": 10 }[entry as string]
      )
    }
  )
})

// Кошик горизонту тримає всю епоху: 32 біти обрізали б її.
it("a pair tombstone evicted at an epoch over 2 ** 32", () => {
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
  expect(seen({ values, hidden: !!stale.hidden, tail })).toEqual(
    seen({ values: { title: 4294967297 }, hidden: true, tail: true })
  )
})
