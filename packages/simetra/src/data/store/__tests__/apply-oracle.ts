import type { CatalogEntry } from "simetra/model"
import {
  OBJECT_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import type { Scope } from "../session"
import { requirementOf } from "../sync/target-state"
import type { CoreLimits, Key, ServerRow, Values, ViewSpec } from "../types"
import {
  ORG,
  TASK,
  isKeys,
  key,
  org,
  settle,
  setup,
  watch,
  type FakeRead,
} from "./core-support"
import { journalOfCore } from "./mark-journal"
import { T, grant, readRow, snapshotOf } from "./rights-support"
import { S } from "./store-support"
import { seen, type Observation } from "./verdict-divergences"
import {
  expectMarks,
  placeMarks,
  titleOf as verdictTitle,
  type Entry,
  type Input as VerdictInput,
  type MarkName,
} from "./verdict-oracle"

/*
 * Оракул застосування (спека вердикту §6.1): кожне місце А.4 над справжнім
 * ядром. Читання вигляду стартує за епохи 20 і стоїть, позначки лягають з 25,
 * новіше читання — 40, слот чи EH після нього — 45; далі відповідь віддано, і
 * все, що просить ядро після неї, стоїть. Число в `title` — епоха читання, що
 * його принесло. Сам вердикт судить `verdict-oracle.ts`; хвоста тут не видно.
 */

const EARLY = 10
const R = 20
const LATE = 40
const E = "e".repeat(64)

export const PROJECT = "Catalog.Project"
const PROJECT_ID = "00000000-0000-4000-8000-0000000000d7"
const { attributes } = catalogEntry()
const rights = catalogRights()
const ref = (name: string, object: string) =>
  catalogEntryAttribute({
    ...{ name, column: `${name}_id`, type: "Ref", required: false },
    ref: { object, constraint: `task_${name}_id_fkey` },
  })
// Ціль — третій об'єкт: у неї свій скоуп, тож вона теж переїжджає.
export const OBJECTS: readonly CatalogEntry[] = [
  catalogEntry({
    rights,
    attributes: [
      ...attributes,
      ref("project", PROJECT_ID),
      ref("parent", OBJECT_ID),
    ],
  }),
  catalogEntry({
    ...{ id: PROJECT_ID, name: "Project", kindLabel: "project", rights },
    table: { schema: "public", name: "project" },
    attributes: attributes.slice(0, 2),
    tabularSections: [],
  }),
  { ...org, rights },
]

/** The judged row, its target, the neighbours before and after it. */
export const ROW = key(5)
export const TARGET = key(9)
export const BEFORE = key(3)
const AFTER = key(7)

export interface Place {
  readonly spec: ViewSpec
  readonly mode: "load" | "reread"
  readonly limits?: Partial<CoreLimits>
  readonly page?: "after" | "before"
  /** The pages miss the row; the second read, by key, finds it. */
  readonly moved?: true
}
const include = ["project"]
const list = { kind: "full", object: TASK, include } as const
export const WINDOW = { kind: "window", object: TASK, include } as const
const KEYS = { kind: "keys", object: TASK, keys: [ROW] } as const
const CARD = { kind: "card", object: TASK, key: ROW, include } as const
const section = {
  ...({ kind: "section", object: TASK, owner: ROW } as const),
  section: "lines",
}
const single = { windowPage: 1 }

/** Every place of А.4; `applyIncluded` runs in each one with `include`. */
export const PLACES = {
  readFull: { spec: list, mode: "load" },
  "readFull over": { spec: list, mode: "load", limits: { fullLimit: 1 } },
  "writePage replace": { spec: WINDOW, mode: "load" },
  "writePage append": {
    ...({ spec: WINDOW, mode: "load", page: "after" } as const),
    limits: single,
  },
  "writePage prepend": {
    ...({ spec: WINDOW, mode: "load", page: "before" } as const),
    limits: single,
  },
  readKeysForm: { spec: KEYS, mode: "load" },
  readCard: { spec: CARD, mode: "load" },
  readSection: { spec: section, mode: "load" },
  "readSection again": { spec: section, mode: "reread" },
  applyKeys: { spec: KEYS, mode: "reread" },
  "writeAgain card": { spec: CARD, mode: "reread" },
  readFullAgain: { spec: list, mode: "reread" },
  readWindowAgain: { spec: WINDOW, mode: "reread" },
  "readWindowAgain moved": { spec: WINDOW, mode: "reread", moved: true },
} as const satisfies Record<string, Place>
export type PlaceName = keyof typeof PLACES
export type Role = "row" | "target"

export interface Input {
  readonly entry: Entry
  readonly marks: readonly MarkName[]
  readonly pair?: "T"
  readonly version?: "lower"
  /** The answer is a marker of the stored copy. */
  readonly marker?: true
  /** Epochs pass between the marks and the answer. */
  readonly later?: true
  /** The server no longer returns the key. */
  readonly absent?: true
}

/** A core whose view has its read held under the marks of the input. */
export async function stageOf(
  place: Place,
  role: Role,
  input: Input,
  /** The answers of the row before it. */
  before: Values = {}
) {
  const { entry, marks, marker } = input
  const { page, mode, spec } = place
  const denies = marks.includes("DP<R")
  const h = setup({
    epoch: E,
    objects: OBJECTS,
    limits: { tombstonesMax: 2, ...place.limits },
    ...(denies ? { rightsSnapshot: true } : {}),
  })
  const { core, fake } = h
  const journal = journalOfCore(core)
  const { epochs, objects, registry } = coreInternals(core)
  const tasks = objects.get(TASK)!
  const projects = objects.get(PROJECT)!
  const object = role === "row" ? TASK : PROJECT
  const judged = role === "row" ? ROW : TARGET
  const { rows, sections } = objects.get(object)!
  const at = (epoch: number) => {
    if (epochs.now() > epoch) throw new Error(`epoch ${epoch} has passed`)
    while (epochs.now() < epoch) epochs.next()
  }
  const write = <X>(fn: (scope: Scope) => X) => {
    let result: X
    core.commit(() => (result = fn({ assert() {} })), core.token())
    return result!
  }

  core.view({ kind: "full", object: ORG }).subscribe(() => {})
  await settle()
  if (denies) {
    const all = ["task", "project", "organization"]
    const allowed = all.map((name) => readRow(S, { object: name }))
    grant(fake, snapshotOf(allowed, [S]))
    core.requestRights()
    await settle()
  }

  const neighbour = page === "before" ? AFTER : BEFORE
  const empty = { status: null, subject: null, project: null, parent: null }
  const values = (k: Key): Values => ({
    ...{ ref: k, org: S, title: String(EARLY) },
    ...(k === TARGET ? {} : { notes: String(EARLY), ...empty }),
    ...(k === ROW ? { project: TARGET } : {}),
    ...(k === neighbour ? before : {}),
  })
  // Вигляд уже тримає рядок: у перечитуванні й під маркером — як свій; ціль —
  // щойно її тримав рядок складу.
  const opened = mode === "reread" || page !== undefined || marker !== undefined
  const known = (r: Role) => role !== r || entry !== "none"
  const composed = opened && page === undefined && known("row")
  fake.insert(TASK, values(neighbour))
  if (known("target")) fake.insert(PROJECT, values(TARGET))
  if (composed) fake.insert(TASK, values(ROW))
  const view = core.view(spec)
  if (opened) {
    watch(view)
    await settle()
  }
  if (!composed) fake.insert(TASK, values(ROW))
  if (!known("target")) fake.insert(PROJECT, values(TARGET))
  // Версія відповіді вища за збережену, доки вхід не каже іншого.
  for (let n = 0; n < 5; n++) fake.edit(TASK, neighbour, {})
  let hole: number | undefined
  if (place.moved) {
    // Мить, коли сторінки рядка не бачать; версії вона не змінює.
    hole = fake.setObjectScopes(TASK, [])
    fake.setObjectScopes(TASK, undefined)
  }
  const brought = { title: String(R), ...(input.pair ? { org: T } : {}) }
  const plain = { title: String(R) }
  const row = role === "row" ? brought : plain
  const target = role === "target" ? brought : plain
  if (marker === undefined || role === "target") fake.edit(TASK, ROW, row)
  if (marker === undefined || role === "row") fake.edit(PROJECT, TARGET, target)

  const served = fake.row(object, judged)!.version
  if (input.absent) fake.remove(object, judged)
  const above = input.version === "lower"
  const stored = (epoch: number, version: number): ServerRow => ({
    ...{ key: judged, version, versionEpoch: E },
    values: { ...values(judged), title: String(epoch), version },
  })
  const put = (s: Scope, epoch: number, by: number) => {
    rows.put(s, stored(epoch, served + (above ? by : by - 3)), epoch, true)
    // Запис тримає інший вигляд: складу цього він не змінює.
    if (rows.get(judged)!.owners === 0) rows.own(s, judged)
  }
  at(EARLY)
  const early = entry.endsWith("<R")
  if (early) write((s) => put(s, EARLY, 1))
  if (entry === "RS<R") {
    at(14)
    write((s) => rows.remove(s, judged, 14))
  }

  at(R)
  fake.hold = () => true
  if (mode === "reread") void core.revalidate(TASK, { visibleOnly: true })
  else if (page === "after") view.loadAfter()
  else if (page === "before") {
    // Завантаження завжди починає з краю порядку: середину дає гідратація.
    const s = [...registry.subsets()].find((x) => x.form.spec === spec)!
    s.window = { ...s.window!, atStart: false }
    view.loadBefore()
  } else if (opened) view.refresh()
  else {
    watch(view)
    await settle()
    // Збережений рядок картки монтування не перечитує.
    if (fake.pending.length === 0) view.refresh()
  }
  await settle()
  const mine = new Set(fake.pending)

  at(24)
  // Один такт: новіше читання переписує рядок з позначкою раніше, ніж журнал
  // судить витік, якого справжній автор позначки не лишив би.
  const late = !early && entry !== "none" && marker === undefined
  const cell = { object, key: judged }
  placeMarks({ epochs, rows, write }, cell, marks)
  if (input.later) at(30)
  if (late) at(LATE)
  if (late || marks.length > 0)
    write((s) => {
      if (role === "row") sections.clearOwner(s, ROW)
      if (late) put(s, LATE, 2)
    })
  if (entry.endsWith(">R")) {
    at(44)
    write((s) =>
      entry === "EH>R"
        ? rows.hideByHorizon(s, [judged])
        : rows.remove(s, judged, 44)
    )
  }
  expectMarks({ epochs, journal }, cell, marks)
  await settle()

  const subset = () =>
    [...registry.subsets()].find((s) => s.form.object.name === TASK)!
  function look(): Observation {
    const s = subset()
    const e = rows.get(judged)
    const held = s.included.get(PROJECT)?.has(TARGET) === true
    const titles = {
      title: e?.row?.values.title,
      ...(role === "row" && held
        ? { target: projects.rows.get(TARGET)?.row?.values.title }
        : {}),
    }
    const known = Object.entries(titles).filter(([, v]) => v !== undefined)
    const demand = requirementOf(s.targetState, "composition-unconfirmed")
    return seen({
      values: Object.fromEntries(known.map(([k, v]) => [k, Number(v)])),
      hidden: e?.removed === undefined && e?.stale.hidden !== undefined,
      removed: e?.removed !== undefined,
      owned: role === "row" ? s.owned.has(judged) : held,
      required: demand?.since ?? null,
      hasNewRows: s.hasNewRows,
    })
  }

  /** What reached the store from the answer: the reads and the judged row. */
  const puts = { reads: new Set<number>(), judged: [] as string[] }
  for (const o of [tasks, projects]) {
    const { put } = o.rows
    o.rows.put = (scope, row, epoch, lazy) => {
      puts.reads.add(epoch)
      if (o.name !== object || row.key !== judged)
        return put(scope, row, epoch, lazy)
      // Прийнятий маркер сховище пише ще одним `put`: місце — за викликом.
      const at = puts.judged.push("") - 1
      const result = put(scope, row, epoch, lazy)
      puts.judged[at] = result
      return result
    }
  }
  /** Answers the held read, both its requests; sees its very `commit`. */
  async function answer(
    moment = (read: FakeRead, round: number) =>
      round === 0 && read.object === TASK && !isKeys(read) ? hole : undefined
  ) {
    const foreign = new Set(fake.pending.filter((read) => !mine.has(read)))
    let got: Observation | undefined
    const { afterCommit } = registry
    registry.afterCommit = (closing) => {
      const notify = afterCommit(closing)
      got ??= look()
      return notify
    }
    for (let round = 0; got === undefined; round++) {
      const reads = fake.pending.filter((read) => !foreign.has(read))
      if (round > 3 || reads.length === 0) throw new Error("no answer")
      for (const read of reads) {
        const taken = fake.take((other) => other === read)
        taken.answer(moment(read, round))
      }
      await settle()
    }
    registry.afterCommit = afterCommit
    return got
  }
  /** From now on the server answers everything. */
  async function release() {
    fake.hold = undefined
    fake.deliverAll()
    await settle(1000)
  }
  const close = () => {
    journal.check()
    h.reads.stop()
    core.close("disposed")
  }
  return {
    ...{ core, fake, view, journal, epochs, rows, sections, tasks, projects },
    ...{ at, write, subset, look, answer, release, puts, close, hole },
  }
}

/**
 * An outcome of `put` and what every place does with it. The places do not read
 * the reason, so one input stands for a class; more only where `main` differs.
 */
interface Outcome {
  readonly input: Input
  /** The verdict and `since`, as the cell of А.2 names them. */
  readonly verdict: string
  /** The judged key itself: a row of a place that takes it, or a target. */
  readonly sees: Observation
  /** The values of an accepted row give its targets: they are of this read. */
  readonly target?: true
  /** A row outside the composition of a re-read raises the hint. */
  readonly hint?: true
  /** The only places of the input; default every one that reaches it. */
  readonly only?: readonly (PlaceName | "target")[]
  readonly on?: readonly {
    readonly divergence: number
    readonly at: readonly (PlaceName | "target")[]
  }[]
}

export const LISTS: readonly PlaceName[] = [
  ...(["applyKeys", "readFullAgain", "readWindowAgain"] as const),
]
const WINDOWS = ["readWindowAgain", "readWindowAgain moved"] as const
const HELD = [...LISTS, "readWindowAgain moved"] as const
const WITHOUT = ["readKeysForm", "readSection", "readSection again"] as const
const PAGES = [
  ...(["readFull", "readFull over", "writePage replace"] as const),
  ...(["writePage append", "writePage prepend"] as const),
]
const WITH = [...PAGES, "readCard", "writeAgain card"] as const
const DEMANDS = [...PAGES, "readCard", ...WITHOUT, "target"] as const

const own = (title: number, more: Partial<Observation> = {}) =>
  seen({ values: { title }, owned: true, ...more })
const GONE = seen({ removed: true, owned: true })
const none = { entry: "none", marks: [] } as const
const live = { entry: "live", marks: [] } as const
const HINT = { divergence: 41, at: LISTS } as const

export const OUTCOMES: readonly Outcome[] = [
  {
    ...{ input: none, verdict: "write" },
    ...{ sees: own(20), target: true, hint: true },
  },
  {
    ...{ input: live, verdict: "write", only: HELD },
    ...{ sees: own(20), target: true },
  },
  {
    ...{ input: { ...none, marks: ["HM"] }, verdict: "hide unproven" },
    ...{ sees: own(20, { hidden: true }), target: true, hint: true },
  },
  {
    input: { ...live, marks: ["P:T"], pair: "T" },
    ...{ verdict: "hide moved-into-marked", only: HELD },
    ...{ sees: own(40, { hidden: true }), target: true },
  },
  {
    input: { ...live, version: "lower" },
    verdict: "reject older-version",
    ...{ sees: own(40), target: true },
  },
  // Надгробок має `since`, та запис є, тож вимоги немає: RS судить інша гілка.
  {
    input: { ...live, marks: ["K"] },
    ...{ verdict: "reject buried 25", only: ["readFull"] },
    ...{ sees: own(40), target: true },
  },
  // Маркер лишається одній мутації: сховище не питає новішого схову.
  {
    input: { entry: "EH>R", marks: [], marker: true },
    ...{ verdict: "reject marker-hidden", only: ["readFull"] },
    ...{ sees: own(10, { hidden: true }), target: true },
  },
  // Є запис — гоїть хвіст, хоч `since` і відомий (Р15); цілей немає (Р12).
  {
    input: { entry: "RS>R", marks: [] },
    ...{ verdict: "reject absent-newer 45", sees: GONE },
    on: [
      { divergence: 42, at: ["readFull"] },
      { divergence: 36, at: ["readFullAgain"] },
      { divergence: 37, at: WINDOWS },
    ],
  },
  {
    input: { ...none, marks: ["K"] },
    ...{ verdict: "reject buried 25", sees: seen({ required: 25 }) },
    on: [{ divergence: 38, at: ["writeAgain card"] }, HINT],
  },
  // Р18: зсув епохи між надгробком і відповіддю.
  {
    input: { ...none, marks: ["K"], later: true },
    ...{ verdict: "reject buried 25", sees: seen({ required: 25 }) },
    only: DEMANDS,
    on: [{ divergence: 43, at: DEMANDS }],
  },
  {
    input: { ...none, marks: ["P:T"], pair: "T" },
    ...{ verdict: "reject buried", sees: seen({}) },
  },
  {
    input: { ...none, marks: ["DP<R"], pair: "T" },
    ...{ verdict: "reject denied", sees: seen({}) },
    on: [
      { divergence: 39, at: WITH },
      { divergence: 40, at: [...WITHOUT, "target"] },
      HINT,
    ],
  },
  {
    ...{ input: { ...live, absent: true }, verdict: "removed divergent" },
    ...{ sees: GONE, on: [{ divergence: 37, at: ["readWindowAgain"] }] },
  },
]

export interface Cell {
  readonly title: string
  readonly place: PlaceName
  readonly role: Role
  readonly outcome: Outcome
  readonly expected: Observation
  readonly divergence?: number
}

/** The input of the verdict oracle that gives this outcome. */
export function verdictInput({ input }: Outcome): VerdictInput {
  const { marker, entry, marks, pair, version, absent } = input
  return {
    ...{ kind: absent ? "absence" : marker ? "marker" : "read", entry, marks },
    ...(pair && { pair }),
    ...(version && { version }),
  }
}

/** The outcome reaches the store there; the test names every pair that does not. */
function reaches(name: PlaceName, role: Role, { input, only }: Outcome) {
  const { spec, moved }: Place = PLACES[name]
  const at = role === "target" ? "target" : name
  if (only !== undefined && !only.includes(at)) return false
  if (role === "target") return "include" in spec && !moved
  if (moved) return input.entry !== "none" && input.absent === undefined
  return input.absent === undefined || !PAGES.some((page) => page === name)
}

function expectedOf(name: PlaceName, role: Role, outcome: Outcome) {
  const { sees, target, hint } = outcome
  const { spec, mode }: Place = PLACES[name]
  if (role === "target") return sees
  // Склад системного перечитування сталий (А.4 «Підказка»).
  if (outcome.input.entry === "none" && LISTS.includes(name))
    return seen({ hasNewRows: hint === true })
  if (!("include" in spec)) return sees
  // Перечитування вікна лишає попередню ціль (`keep`).
  const keeps = mode === "reread" && spec.kind === "window"
  const shown: Record<string, number> = target
    ? { target: 20 }
    : keeps
      ? { target: 10 }
      : {}
  return { ...sees, values: { ...sees.values, ...shown } }
}

/** А.4 as data: a cell per place, role and outcome. */
export const CELLS: readonly Cell[] = Object.keys(PLACES).flatMap((name) =>
  (["row", "target"] as const).flatMap((role) =>
    OUTCOMES.filter((o) => reaches(name as PlaceName, role, o)).map(
      (outcome) => {
        const place = name as PlaceName
        const at = role === "target" ? "target" : place
        const found = outcome.on?.find((row) => row.at.includes(at))
        const input = verdictTitle(verdictInput(outcome))
        const later = outcome.input.later ? ["later"] : []
        return {
          title: [place, role, input, ...later].join("; "),
          ...{ place, role, outcome },
          expected: expectedOf(place, role, outcome),
          ...(found && { divergence: found.divergence }),
        }
      }
    )
  )
)
