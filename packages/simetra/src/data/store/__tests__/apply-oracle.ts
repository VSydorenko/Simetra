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
import {
  DIVERGENCES,
  differing,
  seen,
  type Observation,
} from "./verdict-divergences"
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
const [E0, E] = ["d", "e"].map((c) => c.repeat(64)) as [string, string]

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
const OBJECTS: readonly CatalogEntry[] = [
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
  readonly epoch?: "null" | "null again"
  /** The answer is a marker: of the stored copy or of an older one. */
  readonly marker?: "same" | "older"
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
    epoch: input.epoch === undefined ? E : E0,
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
  if (input.epoch !== undefined) {
    fake.epoch = E
    void core.revalidate(ORG, { visibleOnly: false })
    await settle()
  }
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
  const above = input.version === "lower" || marker === "older"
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
  // Один такт: новіше читання переписує ряд з позначкою раніше, ніж журнал
  // судить витік, якого справжній автор позначки не лишив би.
  const late = !early && entry !== "none" && marker !== "same"
  const cell = { object, key: judged }
  const others = marks.some((m) => m.endsWith(":S")) ? [...rows.keys()] : []
  placeMarks({ epochs, rows, write }, cell, marks)
  if (input.later) at(30)
  if (late || others.length > 0) at(LATE)
  if (late || marks.length > 0)
    write((s) => {
      if (role === "row") sections.clearOwner(s, ROW)
      for (const k of others.filter((other) => other !== judged)) {
        const kept = rows.get(k)!.row!
        rows.put(s, { ...kept, values: { ...kept.values } }, LATE, true)
      }
      if (late) put(s, LATE, 2)
    })
  if (input.epoch === "null again") {
    at(LATE + 1)
    const again = { ...stored(LATE, served - 1), versionEpoch: null }
    write((s) => rows.put(s, again, LATE + 1, true))
  }
  if (entry.endsWith(">R")) {
    at(44)
    write((s) =>
      entry === "EH>R"
        ? rows.hideByHorizon(s, [judged])
        : rows.remove(s, judged, 44)
    )
  }
  if (input.epoch !== undefined) fake.epoch = null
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
      const kind = row.marker === undefined ? "row" : "marker"
      puts.judged[at] = `${kind} ${result}`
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

/** An outcome of `put` and what every place does with it. */
interface Outcome {
  readonly input: Input
  /** The verdict and `since`, as the cell of А.2 names them. */
  readonly verdict: string
  /** What the `put` of `main` answers. */
  readonly put: "written" | "stale-inserted" | "rejected"
  /** The judged key itself: a row of a place that takes it, or a target. */
  readonly sees: Observation
  /** The values of an accepted row give its targets; the epoch they show. */
  readonly target?: number | { readonly load: number; readonly reread: number }
  /** A row outside the composition of a re-read raises the hint. */
  readonly hint?: true
  /** The row of Appendix Б by which `main` gives another verdict here. */
  readonly verdictRow?: number
  readonly on?: readonly {
    readonly divergence: number
    readonly at: readonly (PlaceName | "target")[]
  }[]
}

export const LISTS: readonly PlaceName[] = [
  ...(["applyKeys", "readFullAgain", "readWindowAgain"] as const),
]
const WINDOWS = ["readWindowAgain", "readWindowAgain moved"] as const
const WITHOUT = ["readKeysForm", "readSection", "readSection again"] as const
const WITH = [
  ...(["readFull", "readFull over", "readCard", "writeAgain card"] as const),
  ...(["writePage replace", "writePage append"] as const),
  "writePage prepend",
] as const

const own = (title: number, more: Partial<Observation> = {}) =>
  seen({ values: { title }, owned: true, ...more })
const GONE = seen({ removed: true, owned: true })
const none = { entry: "none", marks: [] } as const
const live = { entry: "live", marks: [] } as const
const both = { load: 20, reread: 10 }
// Цілі відкинутого рядка (Р12).
const TARGETS_OF_REJECTED = [
  { divergence: 36, at: ["readFullAgain"] },
  { divergence: 37, at: WINDOWS },
] as const
const HINT = { divergence: 41, at: LISTS } as const

export const OUTCOMES: readonly Outcome[] = [
  {
    input: none,
    verdict: "write",
    put: "written",
    sees: own(20),
    target: 20,
    hint: true,
  },
  {
    input: { ...none, marks: ["K"] },
    verdict: "reject buried 25",
    put: "rejected",
    sees: seen({ required: 25 }),
    on: [{ divergence: 38, at: ["writeAgain card"] }, HINT],
  },
  // Р18: зсув епохи між надгробком і відповіддю.
  {
    input: { ...none, marks: ["K"], later: true },
    verdict: "reject buried 25",
    put: "rejected",
    sees: seen({ required: 25 }),
    on: [
      { divergence: 38, at: ["writeAgain card"] },
      { divergence: 43, at: ["readFull", "readFull over"] },
      { divergence: 43, at: ["writePage replace", "writePage append"] },
      { divergence: 43, at: ["writePage prepend", "readCard"] },
      { divergence: 43, at: [...WITHOUT, "target"] },
      HINT,
    ],
  },
  {
    input: { ...none, marks: ["P:S"] },
    verdict: "reject buried",
    put: "rejected",
    sees: seen({}),
  },
  ...(["HM", "HZ:K", "HZ:S"] as const).map((mark): Outcome => ({
    ...{
      input: { ...none, marks: [mark] },
      verdict: "hide unproven",
      put: "stale-inserted",
    },
    ...{ sees: own(20, { hidden: true }), target: 20, hint: true },
  })),
  {
    input: { ...none, marks: ["DP<R"], pair: "T" },
    verdict: "reject denied",
    put: "written",
    sees: seen({}),
    on: [
      { divergence: 39, at: WITH },
      { divergence: 40, at: [...WITHOUT, "target"] },
      HINT,
    ],
  },
  { input: live, verdict: "write", put: "written", sees: own(20), target: 20 },
  // Є запис — гоїть хвіст, хоч `since` і відомий.
  {
    input: { ...live, marks: ["K"] },
    verdict: "reject buried 25",
    put: "rejected",
    ...{ sees: own(40), target: 20 },
  },
  {
    input: { ...live, marks: ["P:S"] },
    verdict: "reject buried",
    put: "rejected",
    ...{ sees: own(40), target: 20 },
  },
  ...(["HM", "HZ:K", "HZ:S"] as const).map((mark): Outcome => ({
    ...{
      input: { ...live, marks: [mark] },
      verdict: "reject unproven",
      put: "written",
    },
    ...{ sees: own(40), target: 20, verdictRow: mark === "HM" ? 1 : 2 },
  })),
  {
    input: { ...live, marks: ["P:T"], pair: "T" },
    verdict: "hide moved-into-marked",
    put: "stale-inserted",
    ...{ sees: own(40, { hidden: true }), target: 20 },
  },
  {
    input: { ...live, marks: ["HZ:T"], pair: "T" },
    verdict: "hide moved-into-marked",
    put: "stale-inserted",
    ...{ sees: own(40, { hidden: true }), target: 20, verdictRow: 6 },
  },
  {
    input: { ...live, marks: ["DP<R"], pair: "T" },
    verdict: "hide denied",
    put: "written",
    ...{ sees: own(40, { hidden: true }), target: 20, verdictRow: 22 },
  },
  {
    input: { ...live, version: "lower" },
    verdict: "reject older-version",
    put: "rejected",
    ...{ sees: own(40), target: 20 },
  },
  // Нуль-відповідь і цілі несе без епохи: утримувана лишає своє значення.
  {
    input: { ...live, epoch: "null" },
    verdict: "stale null-epoch-mark",
    put: "stale-inserted",
    ...{ sees: own(40), target: both },
  },
  {
    input: { ...live, epoch: "null again" },
    verdict: "reject null-epoch-repeat",
    put: "rejected",
    ...{ sees: own(40), target: both },
  },
  {
    input: { entry: "EH>R", marks: [] },
    verdict: "reject hidden-newer",
    put: "written",
    ...{ sees: own(40, { hidden: true }), target: 20, verdictRow: 5 },
  },
  {
    input: { entry: "RS>R", marks: [] },
    verdict: "reject absent-newer 45",
    put: "rejected",
    sees: GONE,
    on: [{ divergence: 42, at: ["readFull"] }, ...TARGETS_OF_REJECTED],
  },
  {
    input: { entry: "RS<R", marks: [] },
    verdict: "write",
    put: "written",
    ...{ sees: own(20), target: 20 },
  },
  {
    input: { entry: "RS<R", marks: [], version: "lower" },
    verdict: "write lower-version",
    put: "stale-inserted",
    ...{ sees: own(20), target: 20 },
  },
  {
    input: { entry: "RS<R", marks: ["P:S"] },
    verdict: "reject buried",
    put: "rejected",
    ...{ sees: GONE, on: TARGETS_OF_REJECTED },
  },
  {
    input: { ...live, marker: "same" },
    verdict: "write",
    put: "written",
    ...{ sees: own(10), target: 20 },
  },
  {
    input: { ...live, marker: "older" },
    verdict: "reject marker-mismatch",
    put: "rejected",
    ...{ sees: own(40), target: 20 },
  },
  {
    input: { entry: "EH>R", marks: [], marker: "same" },
    verdict: "reject marker-hidden",
    put: "rejected",
    ...{ sees: own(10, { hidden: true }), target: 20 },
  },
  {
    input: { entry: "RS>R", marks: [], marker: "same" },
    verdict: "reject marker-mismatch",
    put: "rejected",
    sees: GONE,
    on: [
      { divergence: 42, at: ["readFull"] },
      { divergence: 36, at: ["readFullAgain"] },
      { divergence: 37, at: ["readWindowAgain"] },
    ],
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
  const { marker, entry, marks, pair, version, epoch } = input
  return {
    ...{ kind: marker ? "marker" : "read", entry, marks },
    ...(pair && { pair }),
    ...(version && { version }),
    ...(epoch && { epoch }),
    ...(marker === "older" ? { copy: "version" } : {}),
  }
}

/** Why a place never gives the store this outcome; none — it has a cell. */
export function unreachable(
  name: PlaceName,
  role: Role,
  outcome: Outcome
): string | undefined {
  const { input } = outcome
  const { spec, mode, moved }: Place = PLACES[name]
  if (role === "target" && !("include" in spec))
    return "the view has no `include`"
  if (role === "target" && moved)
    return "the targets are read as in `readWindowAgain`"
  if (moved && input.entry === "none")
    return "`writer.ts::readWindowAgain` reads by key only its composition"
  if (input.marker === undefined) return undefined
  if (role === "target" && mode === "load")
    return "`include.ts::completeIncluded` reads targets without `known`"
  if (moved && outcome.put === "rejected")
    return "not staged: the marks would have to land during its second request"
  if (role === "row" && mode === "load" && spec.kind === "window")
    return "`window.ts::fetchPage` sends no `known`"
  return undefined
}

function expectedOf(name: PlaceName, role: Role, outcome: Outcome) {
  const { sees, target, hint } = outcome
  const { spec, mode, page }: Place = PLACES[name]
  if (role === "target") return sees
  // Склад системного перечитування сталий (А.4 «Підказка»).
  if (outcome.input.entry === "none" && LISTS.includes(name))
    return seen({ hasNewRows: hint === true })
  if (!("include" in spec)) return sees
  const keeps = mode === "reread" && spec.kind === "window"
  const shown =
    target === undefined
      ? keeps && page === undefined
        ? 10
        : undefined
      : typeof target === "number"
        ? target
        : target[mode]
  if (shown === undefined) return sees
  return { ...sees, values: { ...sees.values, target: shown } }
}

/** А.4 as data: a cell per place, role and outcome. */
export const CELLS: readonly Cell[] = Object.keys(PLACES).flatMap((name) =>
  (["row", "target"] as const).flatMap((role) =>
    OUTCOMES.filter(
      (o) => unreachable(name as PlaceName, role, o) === undefined
    ).map((outcome) => {
      const place = name as PlaceName
      const { marker, later } = outcome.input
      const at = role === "target" ? "target" : place
      const found = outcome.on?.find((row) => row.at.includes(at))
      const input = verdictTitle(verdictInput(outcome))
      const more = [marker && `copy ${marker}`, later && "later"]
      return {
        title: [place, role, input, ...more].filter(Boolean).join("; "),
        ...{ place, role, outcome },
        expected: expectedOf(place, role, outcome),
        ...(found && { divergence: found.divergence }),
      }
    })
  )
)

/**
 * What `main` shows while it gives another verdict here: the fields of that row
 * of the report, which is judged there. A closed row leaves the list and throws.
 */
export function underVerdict(expected: Observation, n?: number): Observation {
  if (n === undefined) return expected
  const row = DIVERGENCES.find((d) => d.n === n)
  if (row === undefined) throw new Error(`no divergence ${n}: drop verdictRow`)
  const fields = differing(row.main, row.target)
  const { title } = row.main.values
  return {
    ...expected,
    ...(fields.includes("hidden") ? { hidden: row.main.hidden } : {}),
    ...(fields.includes("values.title") && title !== undefined
      ? { values: { ...expected.values, title } }
      : {}),
  }
}
