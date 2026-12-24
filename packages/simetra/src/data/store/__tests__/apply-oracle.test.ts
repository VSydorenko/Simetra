import { frozenValues } from "simetra/model"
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
  ROW,
  TARGET,
  WINDOW,
  stageOf,
  verdictInput,
  type Cell,
  type Input,
  type Place,
  type PlaceName,
} from "./apply-oracle"
import { PROJECT } from "./rights-support"
import {
  advanceTo,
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
import { CELLS as VERDICTS, expectMarks, titleOf } from "./verdict-oracle"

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

  /** The answer of `put` by the act of the verdict; an absence has none. */
  const PUT: Record<string, string> = {
    ...{ write: "written", hide: "hidden", reject: "rejected" },
  }

  async function observe({ place, role, outcome }: Cell) {
    const stage = await stageOf(PLACES[place], role, outcome.input)
    const got = await stage.answer()
    stage.close()
    const { puts, journal } = stage
    // Наслідок справжній: `put` відповів саме так, поза складом його не було.
    const [act = "", ...why] = outcome.verdict.split(" ")
    const answers = PUT[act] && [PUT[act], ...why].join(" ")
    const outside = classOf({ place, role, outcome }) === "outside"
    expect(puts.judged[0]).toBe(outside ? undefined : answers)
    for (const read of puts.reads) expect(read).toBe(20)
    expect(journal.violations).toEqual([])
    judged.values += journal.counts.values
    judged.marks += journal.marks.length
    return { read: 20, seen: got }
  }

  for (const cell of CELLS) {
    const { title, expected, divergence } = cell
    const once = () => observe(cell)
    if (divergence !== undefined)
      divergentCell({ divergence, title, expected, observe: once })
    else
      it(title, async () => {
        const { seen } = await observe(cell)
        expect(seen).toEqual(expected)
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

  const CLASSES = [
    ...["written", "hidden", "refused, live", "refused, removed"],
    ...["refused, since", "refused", "absence", "outside"],
  ]
  function classOf({ place, role, outcome }: Omit<Cell, "title" | "expected">) {
    const { input, verdict, sees } = outcome
    if (role === "row" && input.entry === "none" && LISTS.includes(place))
      return "outside"
    if (input.absent) return "absence"
    if (!verdict.startsWith("reject")) return sees.hidden ? "hidden" : "written"
    if (sees.removed) return "refused, removed"
    if (sees.owned) return "refused, live"
    return sees.required === null ? "refused" : "refused, since"
  }
  const NEW = ["refused, since", "refused"]
  /** Named by hand, apart from the filter of the data: one line per pair. */
  const ABSENT: readonly (readonly [
    place: RegExp,
    role: RegExp,
    classes: readonly string[],
    why: string,
  ])[] = [
    [/Keys|Section/, /target/, CLASSES, "the view has no `include`"],
    [
      /moved/,
      /target/,
      CLASSES,
      "the targets are read as in `readWindowAgain`",
    ],
    [
      /applyKeys|Again$/,
      /row/,
      NEW,
      "a row outside the composition is not `put`",
    ],
    [
      /moved/,
      /row/,
      [...NEW, "outside"],
      "`writer.ts::readWindowAgain` reads by key only its composition",
    ],
    [/moved/, /row/, ["absence"], "the second read proves it in every re-read"],
    [
      /^readFull$|over|^writePage/,
      /row/,
      ["absence"],
      "the page of a list proves no absence",
    ],
    [
      /^read(Full|Keys|Card|Sec)(?!.*Again)|^write/,
      /row/,
      ["outside"],
      "a load and a declared key take the row",
    ],
    [
      /Full|^write|Card|Again$/,
      /target/,
      ["outside"],
      "a target has no composition",
    ],
  ]

  it("every place gives every class of the outcome or is named with its cause", () => {
    const used = new Set<unknown>()
    const wrong: string[] = []
    for (const place of Object.keys(PLACES))
      for (const role of ["row", "target"])
        for (const name of CLASSES) {
          const cells = CELLS.filter(
            (c) => c.place === place && c.role === role && classOf(c) === name
          )
          const why = ABSENT.filter(
            ([p, r, classes]) =>
              p.test(place) && r.test(role) && classes.includes(name)
          )
          for (const rule of why) used.add(rule)
          if (cells.length > 0 !== (why.length === 0) || why.length > 1)
            wrong.push(
              `${place} ${role} ${name}: ${cells.length} ${why.length}`
            )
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
  it("a re-read in flight, started after the tombstone, meets the demand", async () => {
    const st = await settled()
    expect(st.look()).toEqual(seen({ values: { title: 27 }, owned: true }))
    // Знята вимога нового читання вигляду не просить, лише сторінка — своє.
    await st.release()
    expect(st.subset().rereads).toBe(1)
    finish(st)
  })

  // Відоме обмеження (спека вердикту §8): вимогу знімає і читання, яке
  // відкинутої цілі не читало, бо на неї посилається лише нова сторінка.
  it("a target the re-read did not read, and the repeat of its page failed: the next `loadAfter()` brings both", async () => {
    const st = await buried(PLACES["writePage append"], "target")
    st.at(27)
    const page = new Set(st.fake.pending)
    void st.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    const again = new Set(st.fake.pending.filter((read) => !page.has(read)))
    expect(again.size).toBeGreaterThan(0)
    st.at(30)
    expect(await st.answer()).toEqual(seen({ required: 25 }))
    // Перечитування ще летить, а повтор сторінки вже пішов і падає.
    const repeats = st.fake.pending.filter((read) => !again.has(read))
    expect(repeats.map((read) => isPage(read))).toEqual([true])
    for (const read of repeats) read.fail("command.unavailable")
    await settle()
    for (const read of again) st.fake.take((r) => r === read).answer()
    await settle()
    expect(st.look()).toEqual(seen({}))
    const shown = () => st.view.getSnapshot().rows.map(({ key }) => key)
    expect(shown()).toEqual([BEFORE])
    // Такт сторінки не повертає: у вікно вона не входила.
    st.fake.hold = undefined
    void st.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect([shown(), st.look()]).toEqual([[BEFORE], seen({})])
    st.view.loadAfter()
    await settle()
    expect(shown()).toEqual([BEFORE, ROW])
    expect(st.look()).toEqual(seen({ values: { title: 20 }, owned: true }))
    finish(st)
  })

  it.each([
    ["after", "writes the targets of its rows", { project: TARGET }, 20],
    ["after", "keeps the target only the page has", {}, 15],
    ["before", "writes the targets of its rows", { project: TARGET }, 20],
    ["before", "keeps the target only the page has", {}, 15],
  ] as const)("a re-read a page joined %s: %s", async (...args) => {
    const [page, , before, title] = args
    const limits = { windowPage: 1 }
    const place = { ...PLACES.readWindowAgain, limits, page }
    const st = await stageOf(place, "target", NONE, before)
    const reread = new Set(st.fake.pending)
    st.fake.edit(PROJECT, TARGET, { title: "15" })
    const s = st.subset()
    s.window = { ...s.window!, atStart: false }
    if (page === "after") st.view.loadAfter()
    else st.view.loadBefore()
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
    expect(st.puts.judged).toEqual(["rejected absent-newer 42"])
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
    const other = {
      key: ROW,
      version: 1,
      values: frozenValues({ ref: ROW, org: S }),
    }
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
  const row = {
    key: ROW,
    version: 99,
    values: frozenValues({ ...answer, version: 99 }),
  }

  it("patchRows: a rejected row, and a row without an owner", async () => {
    const st = await stageOf(PLACES.applyKeys, "row", {
      ...{ entry: "RS>R", marks: [] },
    })
    const alien = {
      ...row,
      key: BEFORE,
      values: frozenValues({ ...row.values, ref: BEFORE }),
    }
    st.write((s) => st.rows.disown(s, BEFORE))
    let results: ReturnType<Writer["apply"]> | undefined
    commit(st, (w) => {
      const patch = { rows: [row, alien], absent: [] }
      results = w.apply(TASK, patch, 20, "e".repeat(64))
    })
    // Ключа без власника в результатах немає: його `put` не кликали.
    const refused = { result: "rejected", reason: "absent-newer", since: 45 }
    expect(results).toEqual(new Map([[ROW, refused]]))
    expect(st.puts.judged).toEqual(["rejected absent-newer 45"])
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
    expect(st.puts.judged).toEqual(["rejected absent-newer 42"])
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
  /** The re-read starts at 50, these very marks land, the row comes. */
  const reread =
    (
      input: Input,
      mark: (st: Stage) => void,
      names: Input["marks"] = [],
      pair: string = S
    ) =>
    async () => {
      const limits = mark === evict ? NARROW : {}
      const place = { ...PLACES.applyKeys, limits }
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
      // Незроблена позначка лишила б кейс доводити інше.
      expectMarks(st, { object: TASK, key: ROW }, names, 50)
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

  // Запис зупиняє рядок без жодної позначки: доказ лишив лише слот.
  it("an owned key removed meanwhile", async () => {
    const observe = reread(LIVE, (st) => {
      st.write((s) => st.rows.remove(s, ROW, st.epochs.now()))
    })
    expect((await observe()).seen).toEqual(seen({ removed: true, owned: true }))
  })
  it("an owned key that moved into a purged pair", async () => {
    const observe = reread(LIVE, purge({ scope: T }), ["P:T"], T)
    expect((await observe()).seen).toEqual(
      seen({ values: { title: 40 }, hidden: true, owned: true })
    )
  })
  const hide = (st: Stage) => commit(st, (w) => w.hide(TASK, [ROW]))
  const marks: [string, Input["marks"], (st: Stage) => void][] = [
    ["a purge of the key", ["K"], purge({ keys: [ROW] })],
    ["a purge of the pair", ["P:S"], purge({ scope: S })],
    ["`hide` of the key", ["HM"], hide],
    ["the horizon", ["HZ:K", "HZ:S", "HZ:T"], evict],
  ]
  it.each(marks)("a key without an owner under %s", async (_, names, mark) => {
    expect((await reread(NONE, mark, names)()).seen).toEqual(seen({}))
  })
})

describe("`lifts`: a partial read shows no older lazy value", () => {
  /**
   * The card is read at 10; the tail, a list read, starts at 20. `at` — the
   * epoch of the hidden entry before the tail answers.
   */
  const partial = (mark: Act, loaded: boolean, at: number) => async () => {
    const limits = { tombstonesMax: 2, horizonBuckets: 1 }
    const { core, fake, reads } = setup({ limits, epoch: "e".repeat(64) })
    const st = { core }
    const journal = journalOfCore(core)
    const { epochs, objects } = coreInternals(core)
    const until = advanceTo(epochs)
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
      ...[at, "10"],
    ])
    fake.edit(TASK, ROW, { title: "20" })
    // Хвіст і системне перечитування картки — обидва списковою формою.
    expect(fake.pending.filter((read) => !isKeys(read))).toEqual([])
    await answer()
    const { title, notes } = visibleRow(rows.get(ROW)!)!
    journal.check()
    expect(journal.violations).toEqual([])
    reads.stop()
    core.close("disposed")
    return seen({
      values: {
        title: Number(title),
        ...(notes === undefined ? {} : { notes: Number(notes) }),
      },
    })
  }
  type Lazy = Pick<Stage, "core">
  type Act = (st: Lazy) => void
  const hide = (st: Lazy) => commit(st, (w) => w.hide(TASK, [ROW]))
  const cells = {
    // Під самою міткою `hide` вставка бере її епоху (А.2); горизонт епохи
    // витісненого не називає, тож там вона свіжа.
    "inserted hidden under `hide`": partial(hide, false, 11),
    "inserted hidden under the horizon": partial(evict, false, 20),
    "loaded, then hidden": partial(hide, true, 20),
  }
  it.each(Object.entries(cells))("a card %s", async (_, observe) => {
    expect(await observe()).toEqual(seen({ values: { title: 20 } }))
  })
})
