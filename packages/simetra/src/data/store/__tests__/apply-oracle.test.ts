import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { coreInternals } from "../core"
import { visibleRow } from "../object-store"
import type { Values, ViewSpec, Writer } from "../types"
import { rereadKey } from "../writer"
import {
  BEFORE,
  CELLS,
  LISTS,
  OUTCOMES,
  PLACES,
  PROJECT,
  ROW,
  TARGET,
  WINDOW,
  stageOf,
  underVerdict,
  verdictInput,
  type Cell,
  type Input,
  type Place,
  type PlaceName,
} from "./apply-oracle"
import {
  ORG,
  TASK,
  isKeys,
  isPage,
  isValued,
  settle,
  setup,
  taskValues,
  watch,
} from "./core-support"
import { S, T } from "./store-support"
import { expectClean, journalOfCore } from "./mark-journal"
import { divergentCell, seen } from "./verdict-divergences"
import { CELLS as VERDICTS, titleOf } from "./verdict-oracle"

// Контекст запису ядро не віддає назовні, а `rereadKey` без нього не покликати.
const writer = vi.hoisted(() => ({
  context: undefined as Parameters<typeof rereadKey>[0] | undefined,
}))
vi.mock("../writer", async (original) => {
  const real = await original<typeof import("../writer")>()
  const createWriter: typeof real.createWriter = (context, scope) => {
    writer.context = context
    return real.createWriter(context, scope)
  }
  return { ...real, createWriter }
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the places of А.4", () => {
  const judged = { values: 0, marks: 0 }

  async function observe({ place, role, outcome }: Cell) {
    const { input, verdictRow } = outcome
    const stage = await stageOf(PLACES[place], role, input)
    const got = await stage.answer()
    stage.close()
    const { puts, journal } = stage
    // Судить справжній `put`: першим до нього доходить саме названий вид.
    const outside =
      role === "row" && input.entry === "none" && LISTS.includes(place)
    const kind = input.marker === undefined ? "row" : "marker"
    const put = outside ? undefined : `${kind} ${outcome.put}`
    expect(puts.judged[0]).toBe(put)
    for (const read of puts.reads) expect(read).toBe(20)
    // Рядки 1 і 2 — самі порушення видимості; горизонт пари дає його й сусідові.
    const wide = input.marks.includes("HZ:S")
    const found = journal.violations.filter((v) => !wide || v.key !== BEFORE)
    if (verdictRow === 1 || verdictRow === 2) expect(found).not.toEqual([])
    else expect(found).toEqual([])
    judged.values += journal.counts.values
    judged.marks += journal.marks.length
    return { read: 20, seen: got }
  }

  for (const cell of CELLS) {
    const { title, expected, divergence, outcome } = cell
    const once = () => observe(cell)
    if (divergence !== undefined)
      divergentCell({ divergence, title, expected, observe: once })
    else
      it(title, async () => {
        const { seen } = await observe(cell)
        expect(seen).toEqual(underVerdict(expected, outcome.verdictRow))
      })
  }

  afterAll(() => {
    for (const count of Object.values(judged)) expect(count).toBeGreaterThan(0)
  })

  it("every outcome is a cell of А.2 with the same verdict and `since`", () => {
    const named = OUTCOMES.map((outcome) => {
      const title = titleOf(verdictInput(outcome))
      const cell = VERDICTS.find((verdict) => titleOf(verdict) === title)
      return [title, [cell?.verdict, cell?.since].filter(Boolean).join(" ")]
    })
    expect(named).toEqual(
      OUTCOMES.map((o) => [titleOf(verdictInput(o)), o.verdict])
    )
  })

  /** The rows of А.6 that the store of rows gives; of a section — not here. */
  const REASONS = [
    ...["buried", "denied", "absent-newer", "hidden-newer", "unproven"],
    ...["marker-absent", "marker-mismatch", "marker-hidden", "stale-object"],
    ...["null-epoch-repeat", "older-version", "moved-into-marked"],
  ]
  const MARKER = ["marker-mismatch", "marker-hidden"]
  const OWN = REASONS.filter((r) => !/marker-absent|stale-object/.test(r))
  /** Named by hand, apart from the filter of the data: one line per reason. */
  const ABSENT: readonly (readonly [
    place: RegExp,
    role: RegExp,
    reasons: readonly string[],
    why: string,
  ])[] = [
    [/Keys|Section/, /target/, OWN, "the view has no `include`"],
    [/moved/, /target/, OWN, "the targets are read as in `readWindowAgain`"],
    [/^writePage/, /row/, MARKER, "`window.ts::fetchPage` sends no `known`"],
    // Досяжне, але не поставлене: `known` другого читання вже бачить позначки.
    [/moved/, /row/, MARKER, "the marks would have to land during its read"],
    [
      /^readFull$|over|^writePage|^readCard/,
      /target/,
      MARKER,
      "`include.ts::completeIncluded` reads targets without `known`",
    ],
    [
      /./,
      /./,
      ["marker-absent"],
      "`known` names only owned entries; only a purge drops one, and it drops the answer too",
    ],
    [/./, /./, ["stale-object"], "judged below, «an incompatible object»"],
  ]

  it("every place gives every reason of А.6 or is named with its cause", () => {
    const used = new Set<unknown>()
    const wrong: string[] = []
    for (const place of Object.keys(PLACES))
      for (const role of ["row", "target"])
        for (const reason of REASONS) {
          const cells = CELLS.filter(
            (c) =>
              c.place === place &&
              c.role === role &&
              c.outcome.verdict.split(" ")[1] === reason
          )
          const why = ABSENT.filter(
            ([p, r, reasons]) =>
              p.test(place) && r.test(role) && reasons.includes(reason)
          )
          for (const rule of why) used.add(rule)
          if (cells.length > 0 !== (why.length === 0) || why.length > 1)
            wrong.push(`${place} ${role} ${reason}: ${cells.length}`)
        }
    expect(wrong).toEqual([])
    expect(ABSENT.filter((rule) => !used.has(rule))).toEqual([])
    const titles = CELLS.map(({ title }) => title)
    expect(new Set(titles).size).toBe(titles.length)
  })
})

type Stage = Awaited<ReturnType<typeof stageOf>>
/** Every case ends by the observer: nothing older than a mark was shown. */
function finish(st: Stage) {
  st.close()
  expect(st.journal.violations).toEqual([])
}
const NONE = { entry: "none", marks: [] } as const
const LIVE = { entry: "live", marks: [] } as const
/** The read of another view proves the key absent: its tombstone is at 25. */
async function buried(place: Place, role: "row" | "target", before?: Values) {
  const st = await stageOf(place, role, NONE, before)
  const key = role === "row" ? ROW : TARGET
  st.write((s) => st.rows.remove(s, key, st.epochs.now()))
  expect(st.epochs.now()).toBe(25)
  return st
}
const commit = ({ core }: Pick<Stage, "core">, fn: (w: Writer) => void) =>
  core.commit(fn, core.token())
/** One bucket: tombstones of another object evicted, the horizon is of all. */
const evict = (stage: Pick<Stage, "core">) =>
  commit(stage, (w) => w.purge(ORG, { keys: ["u", "v", "w"] }))
const NARROW = { horizonBuckets: 1 }

describe("the order of the answer, its repeats and other reads", () => {
  // Повтор стартував після надгробка, але до відмови: рядок він приймає.
  const settled = async () => {
    const append = PLACES["writePage append"]
    const st = await buried(append, "target", { project: TARGET })
    st.at(27)
    const page = new Set(st.fake.pending)
    void st.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    const again = st.fake.pending.filter((read) => !page.has(read))
    st.at(30)
    await st.answer()
    st.fake.edit(PROJECT, TARGET, { title: "27" })
    for (const read of again) st.fake.take((r) => r === read).answer()
    await settle()
    return st
  }
  divergentCell({
    divergence: 44,
    title: "a re-read in flight, started after the tombstone, meets the demand",
    expected: seen({ values: { title: 27 }, owned: true }),
    async observe() {
      const st = await settled()
      const got = st.look()
      finish(st)
      return { read: 27, seen: got }
    },
  })

  it.each([
    ["writes the targets of its rows", { project: TARGET }, 20],
    ["keeps the target only the joined page has", {}, 15],
  ])("a re-read a page joined meanwhile %s", async (_, before, title) => {
    const place = { ...PLACES.readWindowAgain, limits: { windowPage: 1 } }
    const st = await stageOf(place, "target", NONE, before)
    const reread = new Set(st.fake.pending)
    st.fake.edit(PROJECT, TARGET, { title: "15" })
    st.view.loadAfter()
    await settle()
    for (let n = 0; n < 2; n++) {
      for (const read of st.fake.pending.filter((r) => !reread.has(r)))
        st.fake.take((r) => r === read).answer()
      await settle()
    }
    expect(st.subset().window!.pages).toHaveLength(2)
    expect(st.look()).toMatchObject({ values: { title: 15 }, owned: true })
    st.fake.edit(PROJECT, TARGET, { title: "20" })
    expect(await st.answer()).toMatchObject({ values: { title }, owned: true })
    finish(st)
  })

  it("a joined page lets go no target of the pages before it", async () => {
    const input = { entry: "RS>R", marks: [] } as const
    const append = PLACES["writePage append"]
    const st = await stageOf(append, "row", input, { project: TARGET })
    const kept = { removed: true, owned: true, values: { target: 10 } }
    expect(await st.answer()).toEqual(seen(kept))
    finish(st)
  })

  it("a rejected page repeats itself and the whole view, counted apart", async () => {
    const st = await buried(PLACES["writePage append"], "row")
    await st.answer()
    const { log } = st.fake
    const before = log.length
    const rereads = st.subset().rereads
    await st.release()
    // Перечитування читає й першу сторінку, без курсора; повтор — лише свою.
    const pages = log.slice(before - 1).filter((read) => isPage(read))
    const first = pages.filter(({ query }) => !("where" in query!)).length
    expect([first, st.subset().rereads - rereads]).toEqual([1, 1])
    expect(pages.length - first * 2).toBe(1)
    expect(st.look()).toMatchObject({ owned: true, required: null })
    finish(st)
  })
})

describe("the marks of the apply itself and the proof of absence", () => {
  it.each(["readSection", "readSection again"] as const)(
    "%s: the header its own answer lacks asks for no repeat (#897)",
    async (place) => {
      const input = { ...NONE, absent: true } as const
      const st = await stageOf(PLACES[place], "row", input)
      expect(await st.answer()).toEqual(seen({}))
      const reads = st.fake.log.length
      await st.release()
      expect([st.fake.log.length, st.look()]).toEqual([reads, seen({})])
      finish(st)
    }
  )

  it("readWindowAgain: a row its own answer removed asks for no repeat as a target", async () => {
    const spec: ViewSpec = { ...WINDOW, include: ["parent"] }
    const place = { ...PLACES["readWindowAgain moved"], spec }
    const st = await stageOf(place, "row", LIVE, { parent: ROW })
    // Рядок бачить лише частина цілей; сторінки й читання за ключем — ні.
    const got = await st.answer((read, round) =>
      round === 0 && isKeys(read) ? undefined : st.hole
    )
    expect(st.puts.judged).toEqual(["row rejected"])
    expect(got).toEqual(seen({ removed: true, owned: true }))
    const { rereads } = st.subset()
    await st.release()
    expect(st.subset().rereads).toBe(rereads)
    expect(st.look()).toMatchObject({ removed: false, required: null })
    finish(st)
  })

  it("applyKeys: a key the view does not own stays with its other holder", async () => {
    const input = { ...NONE, absent: true } as const
    const st = await stageOf(PLACES.applyKeys, "row", input)
    const other = { key: ROW, version: 1, values: { ref: ROW, org: S } }
    st.at(40)
    st.write((s) => {
      st.rows.put(s, { ...other, versionEpoch: "e".repeat(64) }, 40, true)
      st.rows.own(s, ROW)
    })
    await st.answer()
    const { owners, removed } = st.rows.get(ROW)!
    expect([owners, removed]).toEqual([1, undefined])
    finish(st)
  })
})

describe("a declared key without an entry", () => {
  const places = [
    ["keys", "readKeysForm"],
    ["card", "readCard"],
  ] as const
  it.each(places)(
    "%s: the demanded load puts the row back",
    async (_, name) => {
      const st = await buried(PLACES[name], "row")
      expect((await st.answer()).required).toBe(25)
      await st.release()
      const back = { owned: true, removed: false, required: null }
      expect(st.look()).toMatchObject({ ...back, values: { title: 20 } })
      finish(st)
    }
  )

  it.each(places)("%s: a re-read that met the demand", async (kind, name) => {
    const st = await buried(PLACES[name], "row")
    await st.answer()
    for (const read of [...st.fake.pending]) read.fail("command.unavailable")
    await settle()
    expect(st.look()).toMatchObject({ owned: false, required: 25 })
    st.fake.hold = undefined
    void st.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    // Склад `keys` змінює лише дія людини, картка — одне місце.
    const taken = kind === "card"
    const met = { owned: taken, hasNewRows: !taken, required: null }
    expect(st.look()).toMatchObject(met)
    finish(st)
  })

  it.each(places)(
    "%s: a purge of the pair restarts the load",
    async (_, name) => {
      const st = await stageOf(PLACES[name], "row", NONE)
      const old = [...st.fake.pending]
      commit(st, (w) => w.purge(TASK, { scope: S }))
      const purged = st.epochs.now()
      for (const read of old) st.fake.take((r) => r === read).answer()
      await settle()
      expect([st.puts.judged, st.look()]).toEqual([[], seen({})])
      expect(st.fake.pending).toHaveLength(old.length)
      await st.release()
      for (const read of st.puts.reads)
        expect(read).toBeGreaterThanOrEqual(purged)
      expect(st.look()).toMatchObject({ values: { title: 20 }, owned: true })
      finish(st)
    }
  )
})

describe("a hidden target stays with the view and its tail shows it", () => {
  const authors: Record<string, (st: Stage) => void> = {
    hide: (st) => commit(st, (w) => w.hide(PROJECT, [TARGET])),
    horizon: evict,
  }
  const places = ["readFull", "readCard", "readFullAgain", "writeAgain card"]
  it.each(
    Object.keys(authors).flatMap((by) => places.map((p) => [by, p] as const))
  )("%s, %s", async (by, name) => {
    const place = { ...PLACES[name as PlaceName], limits: NARROW }
    const st = await stageOf(place, "target", NONE)
    authors[by]!(st)
    const hidden = { values: { title: 20 }, hidden: true, owned: true }
    expect(await st.answer()).toEqual(seen(hidden))
    const refs = () => {
      const row = st.view.getSnapshot().rows.find(({ key }) => key === ROW)
      return isValued(row) ? row.refs?.project : row
    }
    expect(refs()).not.toHaveProperty("values")
    await st.release()
    expect(st.look()).toEqual(seen({ ...hidden, hidden: false }))
    expect(refs()).toHaveProperty("values")
    expectClean(st.journal)
    finish(st)
  })
})

describe("outside a view the result of `put` asks for nothing", () => {
  const answer = { ref: ROW, org: S, title: "20" }
  const row = { key: ROW, version: 99, values: { ...answer, version: 99 } }

  it("patchRows: a rejected row, and a row without an owner", async () => {
    const st = await stageOf(PLACES.applyKeys, "row", {
      ...{ entry: "RS>R", marks: [] },
    })
    const alien = {
      ...row,
      key: BEFORE,
      values: { ...row.values, ref: BEFORE },
    }
    st.write((s) => st.rows.disown(s, BEFORE))
    commit(st, (w) =>
      w.apply(TASK, { rows: [row, alien], absent: [] }, 20, "e".repeat(64))
    )
    expect(st.puts.judged).toEqual(["row rejected"])
    expect(st.look()).toEqual(seen({ removed: true, owned: true }))
    expect(st.rows.get(BEFORE)).toBeUndefined()
    finish(st)
  })

  it("the tail of the core: a row its older read brings", async () => {
    const st = await stageOf(PLACES.readFullAgain, "row", LIVE)
    const view = new Set(st.fake.pending)
    st.write((s) => st.rows.hideByHorizon(s, [ROW]))
    await settle()
    const [tail, ...more] = st.fake.pending.filter((r) => !view.has(r))
    expect([tail!.object, isKeys(tail!), more]).toEqual([TASK, true, []])
    const now = st.epochs.now()
    st.write((s) => st.rows.remove(s, ROW, now))
    st.fake.take((r) => r === tail).answer()
    await settle()
    expect(st.puts.judged).toEqual(["row rejected"])
    expect(st.look()).toMatchObject({ removed: true, required: null })
    finish(st)
  })
})

describe("an incompatible object", () => {
  it.each([
    ["readFull", false],
    ["readFullAgain", true],
    ["readWindowAgain", true],
    ["writeAgain card", true],
  ] as const)(
    "%s: its targets are not written, held ones stay",
    async (name, held) => {
      const st = await stageOf(PLACES[name], "target", LIVE)
      st.core.staleClient(PROJECT)
      const got = await st.answer()
      expect(st.puts.judged).toEqual([])
      expect(got).toMatchObject({
        values: { title: 40 },
        owned: held,
        required: null,
      })
      finish(st)
    }
  )

  it("a target that became incompatible after its answer is not `removed`", async () => {
    const input = { ...LIVE, absent: true } as const
    const place = PLACES["readWindowAgain moved"]
    const st = await stageOf(place, "target", input)
    await st.answer((read, round) => {
      if (round === 1) st.core.staleClient(PROJECT)
      return round === 0 && !isKeys(read) ? st.hole : undefined
    })
    expect(st.look()).toMatchObject({ removed: false, owned: true })
    finish(st)
  })

  it.each(Object.keys(PLACES) as PlaceName[])(
    "%s: its rows do not reach the store and ask for nothing",
    async (name) => {
      const st = await stageOf(PLACES[name], "row", LIVE)
      st.core.staleClient(TASK)
      const { values, required } = await st.answer()
      expect([st.puts.judged, values.title, required]).toEqual([[], 40, null])
      finish(st)
    }
  )
})

describe("`rereadKey` gives its asker only an accepted row", () => {
  /** The re-read starts at 50, `mark` lands, the answer brings the row. */
  const reread =
    (input: Input, mark: (st: Stage) => void, pair: string = S) =>
    async () => {
      const place = { ...PLACES.applyKeys, limits: NARROW }
      const st = await stageOf(place, "row", input)
      st.fake.edit(TASK, ROW, { title: "50", org: pair })
      st.at(50)
      const view = new Set(st.fake.pending)
      // Контекст — цього ядра, а не попереднього тесту.
      writer.context = undefined
      commit(st, () => {})
      let answered = false
      const done = rereadKey(writer.context!, TASK, ROW, {
        form: "list",
        onCommit(outcome) {
          answered = outcome.kind === "read" && outcome.row !== undefined
        },
      })
      await settle()
      const [own, ...more] = st.fake.pending.filter((read) => !view.has(read))
      expect(more).toEqual([])
      mark(st)
      st.fake.take((read) => read === own).answer()
      await done
      const got = { ...st.look(), answered }
      finish(st)
      return { read: 50, seen: got }
    }
  const purge = (target: Parameters<Writer["purge"]>[1]) => (st: Stage) =>
    commit(st, (w) => w.purge(TASK, target))
  const held = { owned: true, answered: true }

  it.each([
    ["an owned key", LIVE, seen({ ...held, values: { title: 50 } })],
    ["a key without an owner", NONE, seen({ answered: true })],
  ] as const)("%s without a mark: the row", async (_, input, expected) => {
    expect((await reread(input, () => {})()).seen).toEqual(expected)
  })

  divergentCell({
    divergence: 45,
    title: "an owned key removed meanwhile",
    expected: seen({ removed: true, owned: true }),
    observe: reread(LIVE, (st) => {
      st.write((s) => st.rows.remove(s, ROW, st.epochs.now()))
    }),
  })
  divergentCell({
    divergence: 46,
    title: "an owned key that moved into a purged pair",
    expected: seen({ values: { title: 40 }, hidden: true, owned: true }),
    observe: reread(LIVE, purge({ scope: T }), T),
  })
  const marks: Record<string, (st: Stage) => void> = {
    "a purge of the key": purge({ keys: [ROW] }),
    "a purge of the pair": purge({ scope: S }),
    "`hide` of the key": (st) => commit(st, (w) => w.hide(TASK, [ROW])),
    "the horizon": evict,
  }
  for (const [name, mark] of Object.entries(marks))
    divergentCell({
      divergence: 47,
      title: `a key without an owner under ${name}`,
      expected: seen({}),
      observe: reread(NONE, mark),
    })
})

describe("`lifts`: a partial read shows no older lazy value", () => {
  /** The card is read at 10; the tail, a list read, starts at 20. */
  const partial = (mark: (st: Lazy) => void, loaded: boolean) => async () => {
    const limits = { tombstonesMax: 2, horizonBuckets: 1 }
    const { core, fake, reads } = setup({ limits, epoch: "e".repeat(64) })
    const st = { core }
    const journal = journalOfCore(core)
    const { epochs, objects } = coreInternals(core)
    const until = (at: number) => {
      while (epochs.now() < at) epochs.next()
    }
    fake.insert(TASK, taskValues(5, { title: "10", notes: "10" }))
    until(10)
    fake.hold = () => true
    watch(core.view({ kind: "card", object: TASK, key: ROW }))
    await settle()
    const answer = async () => {
      fake.pending.slice().forEach((read) => {
        fake.take((other) => other === read).answer()
      })
      await settle()
    }
    if (loaded) await answer()
    else mark(st)
    until(19)
    if (loaded) mark(st)
    else await answer()
    await settle()
    const { rows } = objects.get(TASK)!
    const hidden = rows.get(ROW)!
    expect([hidden.stale.hidden?.epoch, hidden.row?.values.notes]).toEqual([
      ...[20, "10"],
    ])
    fake.edit(TASK, ROW, { title: "20" })
    // Хвіст і системне перечитування картки — обидва списковою формою.
    expect(fake.pending.filter((read) => !isKeys(read))).toEqual([])
    await answer()
    const { title, notes } = visibleRow(rows.get(ROW)!)!
    journal.check()
    // Рядок 18 — саме порушення, коли рядок накрила позначка, а не чужий кошик.
    const leaks = journal.violations.map(({ field }) => field)
    expect(leaks).toEqual(mark === evict ? [] : ["notes"])
    reads.stop()
    core.close("disposed")
    const values = { title: Number(title), notes: Number(notes) }
    return { read: 20, seen: seen({ values }) }
  }
  type Lazy = Pick<Stage, "core">
  const hide = (st: Lazy) => commit(st, (w) => w.hide(TASK, [ROW]))
  const cells = {
    "inserted hidden under `hide`": partial(hide, false),
    "inserted hidden under the horizon": partial(evict, false),
    "loaded, then hidden": partial(hide, true),
  }
  for (const [title, observe] of Object.entries(cells))
    divergentCell({
      ...{ divergence: 18, title: `a card ${title}` },
      expected: seen({ values: { title: 20 } }),
      observe,
    })
})
