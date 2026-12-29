import { frozenValues } from "simetra/model"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { keyId, pairId, type Epochs } from "../epoch"
import type { ObjectStore, RestoredRow, RowEntry } from "../object-store"
import type { OwnerScope, SectionStore } from "../section-store"
import type { Scope } from "../session"
import type { Key, ObjectName, ServerRow, Values } from "../types"
import type { VerdictKind } from "../verdict"
import { ORG, TASK, advanceTo, settle, setup, writeInto } from "./core-support"
import { journalOf, journalOfCore, type MarkJournal } from "./mark-journal"
import { T, grant, orgRoot, scopes, taskR } from "./rights-support"
import { K1, OBJECT, S, harness, row } from "./store-support"
import { watchVerdict } from "./verdict-watch"

/*
 * Адаптер оракула вердикту: будує вхід клітинки А.2 зі справжніх епох, сховищ
 * і знімка прав та дає спостережне; дані — `CELLS`. Блок #954 змінює тут лише
 * `act` і джерело `Verdict.verdict`, не дані.
 *
 * Епохи закріплено: старе читання 10, позначка чи слот до R — 15, R — 20,
 * позначки — від 25, новіше читання 40, слот після R — 45, читання хвоста — 50. Значення `title` є
 * епохою читання, що його принесло, тож спостереження не питає жодного предиката.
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

const EARLY = 10
const R = 20
const LATE = 40
const TAIL = 50
const [E0, E, E2] = ["d", "e", "f"].map((c) => c.repeat(64)) as [
  string,
  string,
  string,
]

/**
 * `K`, `P:S`, `P:T` — tombstones; `HZ:…` — the same, evicted; `HM` — `hideKeys`;
 * `HM*` — the mark of a section owner, which leaves the header row (А.3);
 * `DP` — the snapshot denies T, `DP<R` — and the read started after it.
 */
export type MarkName =
  | ("K" | "P:S" | "P:T" | "HZ:K" | "HZ:S" | "HZ:T")
  | ("HM" | "HM*" | "DP" | "DP<R")

export type Entry = "none" | "live" | "EH<R" | "EH>R" | "RS<R" | "RS=R" | "RS>R"

export type Kind =
  | ("read" | "marker" | "write-back" | "write-back-new")
  | ("journal" | "absence" | "section" | "restore")

export interface Input {
  readonly kind: Kind
  /** The stored row is in S; for `section` it is the header of the owner. */
  readonly entry: Entry
  readonly marks: readonly MarkName[]
  /** The pair of the answer (of the lines); default S. */
  readonly pair?: "T" | "root" | "unknown"
  /** The version of the answer against the stored one; default higher. */
  readonly version?: "equal" | "lower"
  /** The version epoch of the answer; default the current one. */
  readonly epoch?: "other" | "null" | "null again"
  /** The memory of versions knows a newer one. */
  readonly memory?: true
  readonly unowned?: true
  /** The entry holds a lazy field; the answer brings it or not. */
  readonly lazy?: "read" | "not read"
  /** The copy a marker proves is not the stored one. */
  readonly copy?: "version" | "value" | "field" | "epoch"
  /** The section holds lines, or another section of the owner newer ones. */
  readonly lines?: "held" | "newer section"
  /**
   * The pair of the stored row, which only the hydration puts under a denial;
   * default S.
   */
  readonly held?: "T"
  /** The live row is older than the marks and the answer; default newer. */
  readonly stored?: "early"
  /** The tail read, started after every mark, has answered too. */
  readonly then?: "tail"
}

export interface Verdict {
  readonly seen: Observation
  /** The answer of `session.verdict`, or the rule of the store after it. */
  readonly verdict?: string
  readonly since?: number
  /** The epoch of the key tombstone or of the slot of the prepared input. */
  readonly evidence: number | undefined
  /** The row after the answer. */
  readonly after: RowEntry | undefined
  readonly journal: MarkJournal
}

interface Stage {
  readonly epochs: Epochs
  readonly rows: ObjectStore
  readonly sections: SectionStore
  readonly journal: MarkJournal
  write<X>(fn: (scope: Scope) => X): X
  accept(epoch: string): unknown
  /** Of a core only: the first snapshot lands, a write starts, the close. */
  readonly snapshot?: () => Promise<void>
  readonly attempt?: () => () => Promise<boolean>
  readonly close?: () => void
  readonly root?: string
}

/** The real stores under one input: of a harness or, for rights, of a core. */
async function open(input: Input): Promise<Stage> {
  const { kind, marks } = input
  const denies = marks.some((m) => m.startsWith("DP"))
  const limits = { tombstonesMax: 2 }
  if (kind !== "journal" && !denies && input.pair !== "root") {
    // `title` — копія носія: маркер несе її нове значення, тож видно, хто писав.
    const { attributes } = catalogEntry()
    const entry = catalogEntry({
      attributes: attributes.map((a) =>
        a.name === "title" ? { ...a, copy: true } : a
      ),
    })
    const { session, store, sections, write } = harness({ limits, entry })
    const { epochs } = session
    const object = { name: OBJECT, entry, rows: store, sections }
    const journal = journalOf(epochs, [object])
    const accept = (epoch: string) =>
      write(() => session.acceptEpoch(epoch, epochs.now()))
    accept(E0)
    accept(E)
    return { epochs, rows: store, sections, journal, write, accept }
  }

  // Без знімка прав ядро журналу не судить пар, тож його дає лише DP;
  // відповідь `run` чекає позначок.
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const unordered = input.epoch?.startsWith("null") === true
  const h = setup({
    epoch: unordered ? E0 : E,
    limits,
    ...(kind === "journal" && !denies
      ? {}
      : { rightsSnapshot: true, objects: [taskR, orgRoot] }),
    server: ({ server }) => ({
      read: (items) => server.read(items),
      async run(request) {
        if (kind !== "journal") return server.run(request)
        await held
        const value = (await server.run(request)) as {
          operations: { row: Values }[]
        }
        const pair = input.pair === "T" ? { org_id: T } : {}
        return {
          ...value,
          operations: value.operations.map((o) => ({
            ...o,
            row: { ...o.row, ...pair },
          })),
        }
      },
    }),
  })
  const { core, fake } = h
  const journal = journalOfCore(core)
  const { epochs, objects } = coreInternals(core)
  const { rows, sections } = objects.get(TASK)!
  fake.insert(TASK, { ref: K1, org: S, title: "server" })
  fake.holdRights = true
  // Хвіст ядра читає рядок клітинки наново; відповіді він не дістає.
  fake.hold = (read) => read.object === TASK
  grant(fake, scopes(S))
  // Перша відповідь дає ядру поточну епоху версій.
  core.view({ kind: "full", object: ORG }).subscribe(() => {})
  await settle()
  // Епоху сесії перемикає справжня відповідь: читання іншого об'єкта.
  const accept = async (epoch: string) => {
    fake.epoch = epoch
    void core.revalidate(ORG, { visibleOnly: false })
    await settle()
    const e = rows.get(K1)
    if (e !== undefined && !e.stale.epoch) throw new Error("no switch")
  }
  const snapshot = async () => {
    core.requestRights()
    fake.releaseRights()
    await settle()
    if (fake.epoch === E0) await accept(E)
  }
  let root: string | undefined
  if (input.pair === "root") {
    await snapshot()
    // Виняток знімає лише читання прав, надіслане після створення кореня; це
    // надіслано до, тож новіший бар'єр застане вікно відкритим.
    if (marks.includes("DP")) {
      grant(fake, scopes(S))
      core.requestRights()
    }
    const made = await core.create(ORG, {}).settled
    if (!made.ok) throw new Error("no root")
    root = made.rows[0]!.key
  }
  const write = writeInto(core)
  /** A write of the key without an owner: the row `settled` carries. */
  const attempt = () => {
    const expectedVersion = fake.row(TASK, K1)!.version
    const m = core.update(TASK, K1, { title: "new" }, { expectedVersion })
    return async () => {
      release()
      const result = await m.settled
      return result.ok && result.rows[0] !== undefined
    }
  }
  const close = () => {
    h.reads.stop()
    core.close("disposed")
  }
  const more = { snapshot, attempt, close, root }
  return { epochs, rows, sections, journal, write, accept, ...more }
}

/** The judged key of a stage. */
interface At {
  readonly object: ObjectName
  readonly key: Key
}

/** The names of the marks newer than `since` that stand over the ids of the cell. */
function placed(
  journal: MarkJournal,
  { object, key }: At,
  evicted: (id: string) => boolean,
  since: number
) {
  const ids = {
    K: keyId(object, key),
    "P:S": pairId(object, S),
    "P:T": pairId(object, T),
  }
  const names = new Set<string>()
  for (const [name, id] of Object.entries(ids)) {
    if (evicted(id)) names.add(`HZ:${name.at(-1)}`)
    for (const mark of journal.marks) {
      if (mark.id !== id || mark.at <= since || !mark.held()) continue
      const hid = { hideKeys: "HM", hideOwner: "HM*" }[mark.by as string]
      names.add(hid ?? name)
    }
  }
  // Діє лише останній бар'єр.
  const barrier = journal.marks.filter(({ by }) => by === "barrier").at(-1)
  if (barrier?.covers(object, T)) names.add(barrier.at > since ? "DP" : "DP<R")
  return [...names].sort()
}

/** Places the marks after R; a snapshot (`DP`) is the caller's to land. */
export function placeMarks(
  { epochs, rows, write }: Pick<Stage, "epochs" | "rows" | "write">,
  { object, key }: At,
  marks: readonly MarkName[]
) {
  const id = keyId(object, key)
  const bury = (name: string) => {
    if (name === "K") epochs.bury(id)
    else epochs.buryPair(object, name === "S" ? S : T)
  }
  // Горизонт — першим: його витісняють два чужі надгробки, а не названі.
  const evicted = marks.filter((m) => m.startsWith("HZ:"))
  for (const mark of evicted) bury(mark.slice(3))
  if (evicted.length > 0)
    for (const other of ["u", "v"]) epochs.buryPair("Catalog.Other", other)
  for (const mark of marks) {
    if (mark === "HM") write((s) => rows.hideKeys(s, [key]))
    if (mark === "HM*") epochs.hide(id)
    if (mark === "K" || mark.startsWith("P:")) bury(mark.at(-1)!)
  }
}

/** The preparation is proven: these very marks stand over the key. */
export function expectMarks(
  { epochs, journal }: Pick<Stage, "epochs" | "journal">,
  at: At,
  marks: readonly MarkName[],
  since = R
) {
  const evicted = (id: string) => epochs.evictedSince(id, since)
  const names = placed(journal, at, evicted, since)
  if (names.join() !== [...marks].sort().join())
    throw new Error(`marks ${names.join()} instead of ${marks.join()}`)
}

/**
 * The only write back to a store past the writer (`writer-gate-guard.test.ts`):
 * the tests of the block judge the store itself.
 */
export const writeBackTo = (
  rows: ObjectStore,
  ...args: Parameters<ObjectStore["writeBack"]>
) => rows.writeBack(...args)

/** What the section store answers once the verdict let the lines through. */
const SECTION_RESULTS = {
  written: "written",
  rejected: "reject owner-version",
  stale: "stale null-lines",
} as const

/** Builds the input, gives the stores one answer started at R and looks. */
export async function verdictOf(input: Input): Promise<Verdict> {
  const { kind, entry, marks } = input
  const stage = await open(input)
  const { epochs, rows, sections, journal, write, snapshot, attempt } = stage
  const at = advanceTo(epochs)
  const id = keyId(OBJECT, K1)

  const stored = (epoch: number): ServerRow => ({
    ...row(K1, 5, {
      title: epoch,
      ...(input.lazy === undefined ? {} : { notes: epoch }),
    }),
    versionEpoch: E,
  })
  const store = (epoch: number) => {
    at(epoch)
    write((s) => rows.put(s, stored(epoch), epoch, true))
  }
  const hideAt = (epoch: number) => {
    at(epoch - 1)
    write((s) => rows.hideByHorizon(s, [K1]))
  }
  const removeAt = (epoch: number) => {
    at(epoch - 1)
    write((s) => rows.remove(s, K1, epoch - 1))
  }

  const restoreAt = (epoch: number, scope: string) => {
    at(epoch)
    const kept = stored(epoch)
    const init: RestoredRow = {
      ...{ key: K1, state: "row", scope, version: 5, versionEpoch: E },
      row: { ...kept, values: frozenValues({ ...kept.values, org: scope }) },
      ...{ lazyVersions: new Map(), lazyIn: new Map(), stale: false },
    }
    write((s) => {
      rows.drainTail()
      rows.restore(s, init, epoch)
    })
  }

  if (marks.includes("DP<R") && input.pair !== "root") await snapshot!()
  if (input.memory) epochs.remember(id, 9, E)
  const early =
    entry.endsWith("<R") ||
    entry === "RS=R" ||
    kind === "journal" ||
    input.stored === "early"
  if (early && entry !== "none") store(EARLY)
  if (entry === "EH<R") hideAt(15)
  if (entry === "RS<R") removeAt(15)
  if (entry === "RS=R") removeAt(R)
  at(R)
  const settled = kind === "journal" ? attempt!() : undefined

  // Старт спроби бачив рядок, але власник пішов до позначок: `purge` за
  // наявного запису поховав би й ключ, і пару судив би вже він.
  if (kind === "journal" && entry !== "none")
    write((s) => {
      rows.own(s, K1)
      rows.disown(s, K1)
    })

  at(24)
  const judgedKey = { object: OBJECT, key: K1 }
  placeMarks(stage, judgedKey, marks)
  if (marks.includes("DP")) await snapshot!()
  expectMarks(stage, judgedKey, marks)

  // Рядок забороненої пари повз суд садить лише гідратація (вид `restore`).
  if (input.held !== undefined) restoreAt(LATE, T)
  else if (entry !== "none" && !early) store(LATE)
  if (entry === "EH>R") hideAt(45)
  if (entry === "RS>R") removeAt(45)
  const e = rows.get(K1)
  const state =
    e === undefined
      ? "none"
      : e.removed !== undefined
        ? `RS${e.removed.epoch > R ? ">" : e.removed.epoch === R ? "=" : "<"}R`
        : e.stale.hidden !== undefined
          ? `EH${e.stale.hidden.epoch > R ? ">" : "<"}R`
          : "live"
  if (state !== (kind === "journal" ? "none" : entry))
    throw new Error(`entry ${state} instead of ${entry}`)

  const tombstone = journal.marks.filter(
    (mark) => mark.id === id && mark.at > R && !mark.by.startsWith("hide")
  )
  const slot = e?.removed?.epoch
  const evidence = slot !== undefined && slot > R ? slot : tombstone.at(-1)?.at

  const owned = kind === "write-back" && !input.unowned && entry !== "none"
  if (owned) write((s) => rows.own(s, K1))
  const pair = { T, root: stage.root, S, unknown: S }[input.pair ?? "S"]
  const version = { higher: 6, equal: 5, lower: 4 }[input.version ?? "higher"]
  const versionEpoch = {
    current: E,
    other: E2,
    null: null,
    "null again": null,
  }[input.epoch ?? "current"]
  const answer: ServerRow = {
    ...row(K1, version, {
      org: pair,
      title: R,
      ...(input.lazy === "read" ? { notes: R } : {}),
    }),
    versionEpoch,
  }
  const lines = (section: string, of: number, version: number) =>
    write((s) => {
      const scope: OwnerScope = input.pair === "unknown" ? "unknown" : pair!
      const value = [{ key: K1, values: frozenValues({ of }) }]
      const epoch = of === R ? versionEpoch : E
      const rest = [version, epoch, of, scope, "owner-section"] as const
      return sections.put(s, K1, section, value, ...rest)
    })
  if (input.lines !== undefined) {
    at(LATE)
    if (input.lines === "held") lines("lines", LATE, 5)
    else lines("other", LATE, 9)
  }

  // Хвіст забирає той самий `commit`: ядро спорожнює його на виході.
  let tail: string[] = []
  const judged = <X>(fn: (scope: Scope) => X) =>
    write((s) => {
      rows.drainTail()
      const result = fn(s)
      tail = rows.drainTail()
      return result
    })
  /** The caller's part of the outcome: the row in its result, its re-read. */
  let outcome = { answered: false, tail: false }
  let verdict: string | undefined
  let since: number | undefined
  /** The answer of a read: the verdict, then the version rule of the store. */
  const answered = (row: ServerRow, epoch: number) => {
    const asked = watchVerdict(epochs, "read", K1)
    const put = judged((s) => rows.put(s, row, epoch, true))
    const judgement = asked()
    const { result, reason } = { reason: undefined, ...put }
    since = put.result === "rejected" ? put.since : undefined
    if (judgement === undefined) {
      // Маркер звіряє копію до вердикту, тож причину каже лише сховище. Його
      // `since` — зі стану, а не з вердикту: тут його не стверджуємо.
      verdict = reason?.startsWith("marker-") ? `reject ${reason}` : undefined
      since = undefined
    } else if (judgement.act !== "write") {
      verdict = `${judgement.act} ${judgement.reason}`
      // Сховище каже викликачеві саме те, що дав суд.
      const of = judgement.act === "reject" ? judgement.since : undefined
      if (reason !== judgement.reason || since !== of)
        verdict = `${verdict}, the store: ${result} ${reason} ${since}`
    } else if (result === "written") verdict = "write"
    else if (reason === "lower-version") verdict = `write ${reason}`
    else verdict = `${result === "rejected" ? "reject" : result} ${reason}`
  }
  /** The write back of the answer: what the caller gets, and why. */
  const writeBack = (kind: VerdictKind, created: boolean) => {
    const asked = watchVerdict(epochs, kind, K1)
    const result = judged((s) => writeBackTo(rows, s, answer, R, created))
    const judgement = asked()
    if (judgement?.act === "reject") verdict = `skipped ${judgement.reason}`
    else if (judgement !== undefined) verdict = result
    // Непорівнянну епоху судить правило версій до вердикту (Р-954-6); інша
    // відповідь без суду лишає причину порожньою.
    else if (result === "skipped") verdict = "skipped epoch"
    return result
  }
  const act: Record<Kind, () => void> = {
    read: () => answered(answer, R),
    marker() {
      const held = rows.get(K1)?.row ?? stored(LATE)
      const { copy } = input
      const marker = {
        ...held,
        version: copy === "version" ? 4 : held.version,
        values: frozenValues({
          ...held.values,
          ...(copy === "field" ? { status: "open" } : {}),
          ...(copy === "value" ? { org: T } : {}),
        }),
      }
      const values = frozenValues({ ...marker.values, title: R })
      const epoch = copy === "epoch" ? E2 : E
      const marked = { ...marker, versionEpoch: epoch, values, marker }
      answered(marked, R)
    },
    "write-back"() {
      const result = writeBack("write-back", false)
      // Пропущену відповідь ключа з власником викликач перечитує.
      const skipped = result === "skipped"
      outcome = { answered: !skipped, tail: skipped && owned }
    },
    "write-back-new"() {
      const result = writeBack("write-back-new", true)
      const gone = result === "skipped" || result === "older"
      outcome = { answered: !gone, tail: false }
    },
    journal() {},
    absence() {
      const asked = watchVerdict(epochs, "absence", K1)
      judged((s) => rows.remove(s, K1, R))
      const judgement = asked()
      const slot = rows.get(K1)?.removed
      if (judgement?.act === "reject") verdict = `unchanged ${judgement.reason}`
      else if (judgement !== undefined && slot !== undefined)
        verdict = slot.divergent ? "removed divergent" : "removed"
      // Без запису судити нічого: доказ — свіжий надгробок ключа.
      else if (entry === "none" && epochs.tombstoneAt(id) === epochs.now())
        verdict = "tombstone"
      // Видно його лише за тим, що старша відповідь рядка не садить.
      if (entry === "none") judged((s) => rows.put(s, answer, R, true))
    },
    section() {
      const asked = watchVerdict(epochs, "section", K1)
      const result = lines("lines", R, version)
      const judged = asked()
      if (judged?.act === "reject") verdict = `reject ${judged.reason}`
      // Далі відмовляє лише правило версій самого сховища.
      else if (judged !== undefined) verdict = SECTION_RESULTS[result]
    },
    restore() {
      restoreAt(LATE, S)
    },
  }
  // Епоху відповіді читання судить сесія до запису; епоха `run` її не змінює.
  if (input.epoch === "other" && kind === "read") await stage.accept(E2)
  if (input.epoch === "null again") act[kind]()
  act[kind]()
  if (input.then === "tail") {
    at(TAIL)
    const values = frozenValues({ ...answer.values, version: 7, title: TAIL })
    answered({ ...answer, version: 7, values }, TAIL)
  }
  if (settled !== undefined)
    outcome = { answered: await settled(), tail: false }

  const now = rows.get(K1)
  const values: Record<string, number> = {}
  if (kind === "section") {
    const got = sections.get(K1, "lines")?.lines[0]
    if (got !== undefined) values.lines = got.values.of as number
  } else
    for (const field of ["title", "notes"]) {
      const value = now?.row?.values[field]
      if (value !== undefined) values[field] = value as number
    }
  const header = kind === "section" ? undefined : now
  const removed = header?.removed !== undefined
  const observed: Observation = {
    values,
    hidden: !removed && header?.stale.hidden !== undefined,
    removed,
    answered: outcome.answered,
    // Власності, вимоги й підказки вердикт не змінює: їх судить оракул застосування.
    owned: false,
    tail: tail.includes(K1) || outcome.tail,
    required: null,
    hasNewRows: false,
    minVersion: header?.stale.minVersion !== undefined,
  }
  // До закриття: воно спорожнює сховища.
  journal.check()
  stage.close?.()
  const common = { seen: observed, evidence, after: now, journal }
  return {
    ...common,
    ...(verdict === undefined ? {} : { verdict }),
    ...(since === undefined ? {} : { since }),
  }
}

/** A cell of А.2: the input, the verdict with its reason and what is seen. */
export interface Cell extends Input {
  /**
   * The preparation leaves the stored row shown under an evicted tombstone,
   * which neither a `purge` nor a narrowing does (`verdict-read-after.test.ts`,
   * «a purge of … leaves no older value», «a narrowing whose marks are evicted,
   * older answers in flight»): the journal sees that very row, whatever the
   * answer.
   */
  readonly outlives?: true
  readonly verdict: string
  readonly sees: Observation
  /** The epoch of the evidence that a new read lifts. */
  readonly since?: number
}

const RESULTS = ["verdict", "sees", "since", "outlives"]

/** The axes of the input: a missing one is its default. */
export const axesOf = (cell: Input): Partial<Record<string, unknown>> =>
  Object.fromEntries(
    Object.entries(cell).filter(([axis]) => !RESULTS.includes(axis))
  )

export function titleOf(cell: Input) {
  const { kind, entry, marks, ...more } = axesOf(cell)
  const rest = Object.entries(more).map(([axis, value]) => `${axis} ${value}`)
  return [kind, entry, String(marks) || "no marks", ...rest].join("; ")
}

type More = Omit<Partial<Cell>, "kind" | "entry" | "marks" | "verdict" | "sees">
type Line = readonly [
  marks: readonly MarkName[],
  verdict: string,
  sees: Observation,
  more?: More,
]
const of = (kind: Kind, entry: Entry, lines: readonly Line[]): Cell[] =>
  lines.map(([marks, verdict, sees, more]) => {
    return { kind, entry, marks, verdict, sees, ...more }
  })
/** The same line for each of these marks. */
const each = (
  marks: readonly MarkName[],
  verdict: string,
  sees: Observation,
  more?: More
) => marks.map((mark): Line => [[mark], verdict, sees, more])

const NOTHING = seen({})
const WRITTEN = seen({ values: { title: 20 } })
const LOWER = seen({ values: { title: 20 }, tail: true, minVersion: true })
const COVERED = seen({ values: { title: 20 }, hidden: true, tail: true })
const KEPT = seen({ values: { title: 40 } })
const REFUSED = seen({ values: { title: 40 }, tail: true })
const HIDDEN = seen({ values: { title: 40 }, hidden: true, tail: true })
const HIDDEN_STILL = seen({ values: { title: 40 }, hidden: true })
const OLD_HIDDEN = seen({ values: { title: 10 }, hidden: true, tail: true })
const OLD_REFUSED = seen({ values: { title: 10 }, tail: true })
const OLD_KEPT = seen({ values: { title: 10 } })
const OLD_STILL = seen({ values: { title: 10 }, hidden: true })
const SHOWN = seen({ values: { title: 50 } })
const GONE = seen({ removed: true })
const GONE_TAIL = seen({ removed: true, tail: true })
const GIVEN = seen({ answered: true })
const GIVEN_NEW = seen({ values: { title: 20 }, answered: true })
const GIVEN_KEPT = seen({ values: { title: 40 }, answered: true })
const GIVEN_HIDDEN = seen({
  values: { title: 10 },
  hidden: true,
  answered: true,
})
const LAZY_KEPT = seen({ values: { title: 20, notes: 40 } })
const LINES_KEPT = seen({ values: { lines: 40 } })
const LINES = seen({ values: { lines: 20 } })

const moved = { pair: "T" } as const
const equal = { pair: "T", version: "equal" } as const
// Версія покинутої епохи нічого не каже, хоч її число й нижче.
const other = { pair: "T", version: "lower", epoch: "other" } as const
const unordered = { pair: "T", version: "lower", epoch: "null" } as const
const lower = { pair: "T", version: "lower" } as const
const KEY = ["K", "P:S", "HM", "HM*", "HZ:K", "HZ:S"] as const

/** Table А.2, a line per combination; the numbers are of Appendix Б. */
export const CELLS: readonly Cell[] = [
  ...of("read", "none", [
    [[], "write", WRITTEN],
    [[], "write lower-version", LOWER, { memory: true }],
    [["K"], "reject buried", NOTHING, { since: 25 }],
    [["P:S"], "reject buried", NOTHING],
    ...each(["HM", "HM*", "HZ:K", "HZ:S"], "hide unproven", COVERED),
    [["HM", "HZ:K"], "hide unproven", COVERED],
    [["K", "HM"], "reject buried", NOTHING, { since: 25 }],
    [["K", "HZ:S"], "reject buried", NOTHING, { since: 28 }],
    [["P:S", "HM"], "reject buried", NOTHING],
    [["P:S", "HZ:K"], "reject buried", NOTHING],
    [[], "write", WRITTEN, moved],
    [["P:T"], "reject buried", NOTHING, moved],
    [["HZ:T"], "hide unproven", COVERED, moved],
    [["DP"], "reject denied", NOTHING, moved],
    [["DP<R"], "reject denied", NOTHING, moved],
    ...each(["DP", "DP<R"], "write", WRITTEN, { pair: "root" }),
  ]),
  ...of("read", "RS<R", [
    [[], "write", WRITTEN],
    [[], "write", WRITTEN, moved],
    [[], "write lower-version", LOWER, { version: "lower" }],
    [["P:S"], "reject buried", GONE_TAIL],
    [["P:T"], "reject buried", GONE_TAIL, moved],
    [["P:S", "HM"], "reject buried", GONE_TAIL],
    [["P:T", "HM"], "reject buried", GONE_TAIL, moved],
    [["P:S", "HZ:K"], "reject buried", GONE_TAIL],
    [["HM"], "reject unproven", GONE_TAIL],
    [["HM*"], "reject unproven", GONE_TAIL],
    [["HZ:S"], "reject unproven", GONE_TAIL, moved],
    [["HZ:K"], "reject unproven", GONE_TAIL],
    [["HZ:S"], "reject unproven", GONE_TAIL],
    [["HZ:T"], "reject unproven", GONE_TAIL, moved],
    [["DP"], "reject denied", GONE, moved],
    [["DP<R"], "reject denied", GONE, moved],
  ]),
  ...of("read", "RS=R", [[[], "write", WRITTEN]]),
  ...of("read", "RS>R", [
    [[], "reject absent-newer", GONE_TAIL, { since: 45 }],
    ...each(KEY, "reject absent-newer", GONE_TAIL, {
      since: 45,
    }),
    ...each(["P:T", "HZ:T"], "reject absent-newer", GONE_TAIL, {
      ...moved,
      since: 45,
    }),
    ...each(["DP", "DP<R"], "reject denied", GONE, moved),
  ]),
  ...of("read", "EH<R", [
    [[], "write", WRITTEN],
    [[], "write", WRITTEN, moved],
    [[], "write", seen({ values: { title: 20, notes: 20 } }), { lazy: "read" }],
    [[], "write", WRITTEN, { lazy: "not read" }],
    [[], "reject older-version", OLD_STILL, { version: "lower" }],
    [[], "reject older-version", OLD_STILL, lower],
    // Горизонт і мітка власника ТЧ, на відміну від `hideKeys`, EH не ставлять.
    ...each(["HZ:K", "HZ:S"], "reject unproven", OLD_HIDDEN),
    [["HM*"], "reject unproven", OLD_HIDDEN],
    ...each(["HZ:K", "HZ:S", "HM*"], "reject unproven", OLD_HIDDEN, {
      version: "lower",
    }),
    ...each(["HZ:T"], "hide moved-into-marked", OLD_HIDDEN, {
      ...moved,
    }),
    [["HZ:T"], "reject older-version", OLD_STILL, lower],
    // Хвіст, що стартував після позначки, показує рядок, який лишився схованим.
    ...each(["HZ:K", "HZ:S", "HM*"], "write", SHOWN, { then: "tail" }),
    ...each(["HZ:K", "HZ:S", "HM*"], "write", SHOWN, {
      version: "lower",
      then: "tail",
    }),
    [["HZ:T"], "write", SHOWN, { ...moved, then: "tail" }],
    [["P:T"], "hide moved-into-marked", OLD_HIDDEN, moved],
    [["P:T"], "reject older-version", OLD_STILL, lower],
    [["DP"], "hide denied", OLD_STILL, moved],
    [["DP"], "reject older-version", OLD_STILL, lower],
    [["DP<R"], "hide denied", OLD_STILL, moved],
  ]),
  ...of("read", "EH>R", [
    [[], "reject hidden-newer", HIDDEN],
    [[], "reject hidden-newer", HIDDEN, { version: "lower" }],
    ...each(["K", "P:S"], "reject hidden-newer", HIDDEN),
    ...each(["HM", "HM*", "HZ:K", "HZ:S"], "reject hidden-newer", HIDDEN),
    [["HZ:T"], "reject hidden-newer", HIDDEN, moved],
    [["DP<R"], "reject hidden-newer", HIDDEN, moved],
    ...each(["P:T", "DP"], "reject hidden-newer", HIDDEN, moved),
  ]),
  ...of("read", "live", [
    [[], "write", WRITTEN],
    [[], "write", WRITTEN, moved],
    [[], "write", WRITTEN, equal],
    [[], "write", WRITTEN, { version: "lower", epoch: "other" }],
    [[], "write", WRITTEN, other],
    [[], "write", LAZY_KEPT, { lazy: "not read" }],
    [["K"], "reject buried", REFUSED, { since: 25 }],
    [["P:S"], "reject buried", REFUSED],
    [["HM"], "reject unproven", REFUSED],
    [["HM*"], "reject unproven", REFUSED],
    ...each(["HZ:K", "HZ:S"], "reject unproven", REFUSED),
    // Вік запису реакції не змінює: рядок, старіший і за позначку, і за R.
    [[], "write", WRITTEN, { stored: "early" }],
    [[], "write", WRITTEN, { ...moved, stored: "early" }],
    [["HM*"], "reject unproven", OLD_REFUSED, { stored: "early" }],
    ...each(["HZ:K", "HZ:S"], "reject unproven", OLD_REFUSED, {
      stored: "early",
      outlives: true,
    }),
    [
      ["P:T"],
      "hide moved-into-marked",
      OLD_HIDDEN,
      { ...moved, stored: "early" },
    ],
    [["DP"], "hide denied", OLD_HIDDEN, { ...moved, stored: "early" }],
    [
      ["HZ:T"],
      "hide moved-into-marked",
      OLD_HIDDEN,
      { ...moved, stored: "early" },
    ],
    // Нижча версія переїзду не доводить і над старим записом.
    [[], "reject older-version", OLD_KEPT, { ...lower, stored: "early" }],
    ...(["HM*", "HZ:K", "HZ:S"] as const).flatMap((mark) =>
      (["P:T", "DP"] as const).map((incoming): Line => [
        [mark, incoming],
        "reject unproven",
        OLD_REFUSED,
        {
          ...{ ...lower, stored: "early" },
          ...(mark === "HM*" ? {} : { outlives: true }),
        },
      ])
    ),
    // Переїзд: доведений ховає, нижча версія нічого не доводить.
    [["P:T"], "hide moved-into-marked", HIDDEN, moved],
    [["P:T"], "hide moved-into-marked", HIDDEN, equal],
    [["P:T"], "hide moved-into-marked", HIDDEN, other],
    [["P:T"], "hide moved-into-marked", HIDDEN, unordered],
    [["P:T"], "reject older-version", KEPT, lower],
    [["HZ:T"], "hide moved-into-marked", HIDDEN, moved],
    [["HZ:T"], "hide moved-into-marked", HIDDEN, equal],
    [["HZ:T"], "hide moved-into-marked", HIDDEN, other],
    ...each(["HZ:T"], "hide moved-into-marked", HIDDEN, {
      ...unordered,
    }),
    [["HZ:T"], "reject older-version", KEPT, lower],
    [["DP"], "hide denied", HIDDEN, moved],
    [["DP"], "hide denied", HIDDEN, equal],
    [["DP"], "hide denied", HIDDEN, other],
    [["DP"], "reject older-version", KEPT, lower],
    [["DP<R"], "hide denied", HIDDEN, moved],
    [["DP<R"], "hide denied", HIDDEN, equal],
    [["DP<R"], "hide denied", HIDDEN, other],
    [["DP"], "hide denied", HIDDEN, unordered],
    [["DP<R"], "hide denied", HIDDEN, unordered],
    [["DP<R"], "reject older-version", KEPT, lower],
    [[], "reject older-version", KEPT, { version: "lower" }],
    [[], "reject older-version", KEPT, lower],
    // Спершу позначки K і P_s, потім версія.
    ...each(["K"], "reject buried", REFUSED, {
      version: "lower",
      since: 25,
    }),
    [["P:S"], "reject buried", REFUSED, { version: "lower" }],
    ...each(["HM", "HZ:K", "HZ:S"], "reject unproven", REFUSED, {
      version: "lower",
    }),
    // Порядок доказів: певна на K чи P_s, далі P_i, далі HM і HZ.
    ...(["P:T", "HZ:T"] as const).flatMap((incoming, i): Line[] => {
      const more = moved
      const since = i === 0 ? 25 : 28
      return [
        [["K", incoming], "reject buried", REFUSED, { ...more, since }],
        [["P:S", incoming], "reject buried", REFUSED, more],
      ]
    }),
    ...(["HM", "HZ:K", "HZ:S"] as const).flatMap((mark): Line[] => {
      const hides = "hide moved-into-marked"
      const refuses = "reject unproven"
      return [
        [[mark, "P:T"], hides, HIDDEN, moved],
        [[mark, "DP"], "hide denied", HIDDEN, moved],
        [[mark, "HZ:T"], hides, HIDDEN, moved],
        [[mark, "HZ:T"], refuses, REFUSED, lower],
      ]
    }),
    // Нижча версія переїзду не доводить: лишаються HM і HZ, рядок стоїть з хвостом.
    [["HM", "P:T"], "reject unproven", REFUSED, lower],
    [["HM", "DP"], "reject unproven", REFUSED, lower],
    [["HM*", "P:T"], "reject unproven", REFUSED, lower],
    [["HM*", "DP"], "reject unproven", REFUSED, lower],
    [["HZ:K", "P:T"], "reject unproven", REFUSED, lower],
    [["HZ:K", "DP"], "reject unproven", REFUSED, lower],
    [["HZ:S", "P:T"], "reject unproven", REFUSED, lower],
    [["HZ:S", "DP"], "reject unproven", REFUSED, lower],
    [[], "stale null-epoch-mark", REFUSED, { epoch: "null" }],
    [[], "stale null-epoch-mark", REFUSED, unordered],
    [[], "reject null-epoch-repeat", KEPT, { epoch: "null again" }],
    [["HM"], "reject unproven", REFUSED, { epoch: "null" }],
    [["HM"], "reject unproven", REFUSED, { epoch: "null again" }],
  ]),
  ...of("marker", "none", [
    [[], "reject marker-absent", NOTHING],
    ...each(KEY, "reject marker-absent", NOTHING),
  ]),
  ...of("marker", "live", [
    [[], "write", WRITTEN],
    [["K"], "reject buried", REFUSED, { since: 25 }],
    [["P:S"], "reject buried", REFUSED],
    [["HM"], "reject unproven", REFUSED],
    [["HM*"], "reject unproven", REFUSED],
    ...each(["HZ:K", "HZ:S"], "reject unproven", REFUSED),
    [[], "reject marker-mismatch", REFUSED, { copy: "version" }],
    [[], "reject marker-mismatch", REFUSED, { copy: "value" }],
    [[], "reject marker-mismatch", REFUSED, { copy: "field" }],
    [[], "reject marker-mismatch", REFUSED, { copy: "epoch" }],
  ]),
  ...of("marker", "RS<R", [[[], "reject marker-mismatch", GONE_TAIL]]),
  ...of("marker", "RS>R", [[[], "reject marker-mismatch", GONE_TAIL]]),
  ...of("marker", "EH<R", [
    [[], "write", WRITTEN],
    ...each(["HZ:K", "HZ:S"], "reject unproven", OLD_HIDDEN),
    [["HM*"], "reject unproven", OLD_HIDDEN],
  ]),
  ...of("marker", "EH>R", [
    [[], "reject marker-hidden", HIDDEN],
    [[], "reject marker-mismatch", HIDDEN, { copy: "version" }],
  ]),
  ...of("write-back", "live", [
    [[], "written", GIVEN_NEW],
    [[], "older", GIVEN_KEPT, { version: "lower" }],
    ...each(KEY, "skipped marked", REFUSED),
    [[], "skipped moved", REFUSED, moved],
    [["P:T"], "skipped marked", REFUSED, moved],
    [[], "skipped epoch", REFUSED, { epoch: "other" }],
    [[], "unowned", GIVEN_KEPT, { unowned: true }],
    ...each(KEY, "skipped marked", KEPT, { unowned: true }),
    // Без власника судиться пара відповіді, а не збережена.
    // Запис без власника живе лише в межах `commit`, тож справжній код цих
    // клітинок досі не досягає. Без запису той самий суд.
    [["P:T"], "skipped marked", KEPT, { ...moved, unowned: true }],
    [["HZ:T"], "skipped marked", KEPT, { ...moved, unowned: true }],
    ...each(["DP", "DP<R"], "skipped denied", KEPT, {
      ...moved,
      unowned: true,
    }),
    [[], "unowned", GIVEN_KEPT, { ...moved, unowned: true }],
    [[], "skipped epoch", KEPT, { unowned: true, epoch: "other" }],
  ]),
  ...of("write-back", "EH<R", [
    [[], "skipped slot", OLD_HIDDEN],
    // Без власника запис живе в межах одного `commit`: ні EH чи RS, ні переїзд
    // не судяться, лише епоха й позначки.
    [[], "unowned", GIVEN_HIDDEN, { ...moved, unowned: true }],
    [["DP<R"], "skipped denied", OLD_STILL, { ...moved, unowned: true }],
  ]),
  ...of("write-back", "EH>R", [[[], "skipped slot", HIDDEN]]),
  ...of("write-back", "RS<R", [[[], "skipped slot", GONE_TAIL]]),
  ...of("write-back", "RS>R", [[[], "skipped slot", GONE_TAIL]]),
  ...of("write-back", "none", [
    [[], "unowned", GIVEN],
    ...each(KEY, "skipped marked", NOTHING),
    [[], "unowned", GIVEN, moved],
    ...each(["P:T", "HZ:T"], "skipped marked", NOTHING, moved),
    ...each(["DP", "DP<R"], "skipped denied", NOTHING, moved),
    [["DP"], "unowned", GIVEN, { pair: "root" }],
    [[], "skipped epoch", NOTHING, { epoch: "other" }],
  ]),
  ...of("write-back-new", "none", [
    [[], "inserted", GIVEN_NEW],
    ...each(KEY, "skipped marked", NOTHING),
    [[], "inserted", GIVEN_NEW, moved],
    ...each(["P:T", "HZ:T"], "skipped marked", NOTHING, moved),
    ...each(["DP", "DP<R"], "skipped denied", NOTHING, moved),
    [["DP"], "inserted", GIVEN_NEW, { pair: "root" }],
    [[], "skipped epoch", NOTHING, { epoch: "other" }],
    [[], "older", NOTHING, { memory: true }],
  ]),
  // Власне створення — лише без запису: наявний рядок без власника не пишеться.
  ...of("write-back-new", "live", [[[], "unowned", GIVEN_KEPT]]),
  // Рядок у `settled`; `live` — рядок був на старті спроби, у парі S.
  ...of("journal", "none", [
    [[], "given", GIVEN],
    ...each(KEY, "skipped marked", NOTHING),
    // Скоуп старту невідомий, тож позначка іншої пари об'єкта рядка не
    // забороняє (`client-write.md` «Відомі обмеження»).
    ...each(["P:T", "HZ:T", "DP"], "given", GIVEN),
    [["DP<R"], "given", GIVEN],
    [[], "given", GIVEN, moved],
    ...each(["DP", "DP<R"], "skipped denied", NOTHING, moved),
  ]),
  ...of("journal", "live", [
    [[], "given", GIVEN],
    // Скоуп старту — дозволена пара, тож заборонену пару відповіді тут не питають.
    [["DP<R"], "skipped denied", NOTHING, moved],
    ...each(KEY, "skipped marked", NOTHING),
    // Відповідь уже в T: пару старту судить лише журнал.
    [[], "given", GIVEN, moved],
    ...each(["P:S", "HZ:S", "P:T", "HZ:T"], "skipped marked", NOTHING, moved),
  ]),
  ...of("absence", "none", [[[], "tombstone", NOTHING]]),
  ...of("absence", "live", [
    [[], "removed divergent", GONE_TAIL],
    ...each(["K", "P:S"], "unchanged marked", KEPT),
    ...each(["HM", "HM*", "HZ:K", "HZ:S"], "removed divergent", GONE_TAIL),
    // Заборона пари доказу не зупиняє: інакше вона лишила б значення видимим.
    [["DP<R"], "removed divergent", GONE_TAIL, { held: "T" }],
  ]),
  ...of("absence", "EH<R", [[[], "removed", GONE]]),
  ...of("absence", "EH>R", [
    [[], "removed divergent", GONE_TAIL],
    ...each(["K", "P:S"], "unchanged marked", HIDDEN_STILL),
  ]),
  ...of("absence", "RS<R", [[[], "removed", GONE]]),
  ...of("absence", "RS=R", [[[], "removed", GONE]]),
  ...of("absence", "RS>R", [
    [[], "removed divergent", GONE_TAIL],
    ...each(["K", "P:S"], "unchanged marked", GONE),
  ]),
  ...of("section", "live", [
    [[], "written", LINES],
    ...each(KEY, "reject marked", NOTHING),
    [[], "written", LINES, moved],
    ...each(["P:S", "P:T", "HZ:T"], "reject marked", NOTHING, moved),
    ...each(["HZ:S"], "reject marked", NOTHING, moved),
    [["DP"], "reject denied", NOTHING, moved],
    [["DP<R"], "reject denied", NOTHING, moved],
    [["DP"], "written", LINES, { pair: "root" }],
    [[], "written", LINES, { lines: "newer section", epoch: "other" }],
    [[], "reject owner-version", NOTHING, { lines: "newer section" }],
    [[], "written", LINES, { lines: "held" }],
    [[], "stale null-lines", LINES_KEPT, { lines: "held", epoch: "null" }],
  ]),
  ...of("section", "none", [
    [[], "written", LINES, { pair: "unknown" }],
    ...each([...KEY, "P:T", "HZ:T", "DP"], "reject marked", NOTHING, {
      pair: "unknown",
    }),
    // Пари не названо, а останнє поховання старше за R.
    [["DP<R"], "written", LINES, { pair: "unknown" }],
  ]),
  ...of("section", "EH<R", [[[], "written", LINES]]),
  ...of("section", "EH>R", [[[], "reject slot", NOTHING]]),
  ...of("section", "RS<R", [[[], "reject slot", NOTHING]]),
  ...of("section", "RS>R", [[[], "reject slot", NOTHING]]),
  ...of("restore", "none", [[[], "write", KEPT], ...each(KEY, "write", KEPT)]),
]
