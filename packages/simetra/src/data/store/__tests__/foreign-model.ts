import fc from "fast-check"
import { coreInternals } from "../core"
import type { DefectFlag } from "../defects"
import type { Key, ViewSpec } from "../types"
import { S, isPage, key, keysIn, settle, watch } from "./core-support"
import {
  CLIENT,
  DEAL,
  addClient,
  addDeal,
  byClient,
  clientKey,
  roadSetup,
} from "./foreign-support"
import { T, grant, readRow, snapshotOf } from "./rights-support"

/*
 * Мала модель вікна в порядку за полем через посилання
 * (`docs/architecture/client-data.md` «Порядок за полем через посилання»,
 * «Об'єкти на шляхах порядку»): справжнє ядро над фейковим сервером, угоди за
 * назвою клієнта. Клієнти — у власному скоупі, тож право на них зникає й
 * повертається окремо; одного з них людина не бачить ніколи, в одного назва
 * порожня, в однієї угоди клієнта немає.
 *
 * Окремий файл, а не профіль великої моделі: її оракул місця бере значення
 * порядку з видимого рядка, а тут їх у рядку немає. Що показувати, модель
 * знає зі своїх кроків, у ядра не питає; у пам'ять вигляду дивиться лише
 * оракул витоку — назв там не має бути взагалі.
 */

const DEALS = 7
const NAME = "client.name"
/** The client nobody sees. */
const SECRET = 5
/** The client whose name stays in sight when the right to the others goes. */
const KEPT = 3
const PAGE = 2
const LOST_ORG = "00000000-0000-4000-8000-0000000000e7"

const spec: ViewSpec = {
  ...{ kind: "window", object: DEAL, pageSize: PAGE },
  orderBy: byClient("asc", NAME),
}

const deal = fc.integer({ min: 1, max: DEALS })
const client = fc.integer({ min: 1, max: SECRET })

/** Кроки, що місць рядків не міняють: межі сторінок тоді точні. */
const CALM = fc.oneof(
  { weight: 3, arbitrary: fc.record({ t: fc.constant("page" as const) }) },
  fc.record({ t: fc.constant("reread" as const) }),
  // Чужа зміна угоди доходить іншим виглядом: рядок новий, клітинка стара.
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant("touch" as const), deal }),
  },
  // Відповіді далі чекають у дорозі, прочитані правами цієї миті.
  fc.record({ t: fc.constant("stop" as const), isOn: fc.boolean() }),
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant("answer" as const), at: fc.nat(9) }),
  }
)
const RIGHTS = fc.record({
  t: fc.constant("rights" as const),
  isGiven: fc.boolean(),
})
const MOVING = fc.oneof(
  fc.record({ t: fc.constant("rename" as const), client, to: fc.nat(99) }),
  fc.record({ t: fc.constant("move" as const), deal, client }),
  fc.record({
    ...{ t: fc.constant("own" as const), deal, client },
    // Хтось змінив угоду раніше: база людини стара.
    isLate: fc.boolean(),
  }),
  { weight: 2, arbitrary: RIGHTS },
  // Читання клітинок стоїть у дорозі зі старою назвою, а сторінка, що почалась
  // після перейменування, його переганяє.
  fc.record({ t: fc.constant("overtake" as const), to: fc.nat(99) }),
  fc.record({ t: fc.constant("refresh" as const) })
)
const steps = <X>(arbitrary: fc.Arbitrary<X>) =>
  fc.array(arbitrary, { minLength: 4, maxLength: 24, size: "max" })
export const FOREIGN_STEPS = fc.oneof(
  { weight: 1, arbitrary: steps(CALM) },
  {
    weight: 1,
    arbitrary: steps(fc.oneof({ weight: 3, arbitrary: CALM }, RIGHTS)),
  },
  {
    weight: 2,
    arbitrary: steps(fc.oneof({ weight: 2, arbitrary: CALM }, MOVING)),
  }
)
type Step =
  typeof CALM extends fc.Arbitrary<infer A>
    ? typeof MOVING extends fc.Arbitrary<infer B>
      ? A | B
      : never
    : never

/** The states without which an invariant is empty. */
export const emptyForeignCounters = () => ({
  lossWithValues: 0,
  lossWithAnswerOnTheRoad: 0,
  rightReturned: 0,
  pageOverUnreadRow: 0,
  refusedOwnEdit: 0,
  hiddenCell: 0,
  calmEnd: 0,
  rightsOnlyEnd: 0,
  overtaken: 0,
  lossAtEnd: 0,
  pastFullEnd: 0,
  queuedOwnEdit: 0,
})
export const foreignCounters = emptyForeignCounters()

/** What each oracle says when it is broken; the self-check matches on it. */
export const FOREIGN_ORACLES = {
  leak: "a value of a target the reader lost is in the view",
  moved: "a shown row moved",
  rows: "paging lost or doubled a row",
  unread: "a shown row stays without its cells",
  truth: "a cell is not what the server has",
} as const

const NOT_READ = "not read"
const NO_ACCESS = "no access"

/** Runs the steps over a new core; throws with the text of the broken oracle. */
export async function runForeign(
  steps: readonly Step[],
  defects: readonly DefectFlag[] = []
): Promise<void> {
  // Права — окремим запитом: зупинена дорога тримає лише рядки.
  const h = roadSetup({ isApart: true, limits: { readParallel: 100 } })
  const { core, fake, road } = h
  for (const flag of defects) h.inspect.defects.add(flag)
  const names = new Map<number, string | null>()
  const clientOf = new Map<number, number | null>()
  let isGiven = true
  let isCalm = true
  /** Nothing moved the rows but the rights: whatever they moved is told at once. */
  let isOnlyRights = true
  let issued = 0
  const deals = readRow(S, { object: "deal" })
  const clients = readRow(T, { object: "client" })
  const kept = readRow(S, { object: "client" })

  const fail = (oracle: keyof typeof FOREIGN_ORACLES, at: string): never => {
    throw new Error(`${FOREIGN_ORACLES[oracle]} (${at})`)
  }
  /** Each name is new, so a name met anywhere says which state it is from. */
  const owners = new Map<string, { of: number; number: number }>()
  const nextName = (of: number, sort: number) => {
    const number = ++issued
    const name = `n${String(sort).padStart(2, "0")}-${of === KEPT ? "kept" : "nm"}${number}`
    owners.set(name, { of, number })
    return name
  }
  const show = () => fake.setVisibleScopes([S, ...(isGiven ? [T] : []), null])

  const handle = core.view(spec)
  const view = () => coreInternals(core).registry.find(spec)!
  const cellOf = (row: Key) => {
    const cells = handle.getSnapshot().cells?.get(row)
    if (cells === undefined) return NOT_READ
    return cells.hidden?.includes(NAME) === true
      ? NO_ACCESS
      : cells.values[NAME]
  }
  const expected = (n: number) => {
    const of = clientOf.get(n)!
    if (of === null) return null
    return of === KEPT || (isGiven && of !== SECRET)
      ? names.get(of)!
      : NO_ACCESS
  }
  type Place = readonly [number, string, Key]
  /** The order of the server: names, then empty ones, then no access; the key decides. */
  const placesNow = () =>
    new Map(
      [...clientOf.keys()].map((n): [number, Place] => {
        const name = expected(n)
        return [
          n,
          name === NO_ACCESS
            ? [2, "", key(n)]
            : name === null
              ? [1, "", key(n)]
              : [0, name, key(n)],
        ]
      })
    )
  /** Where the rows stood from each moment of the server clock on. */
  const history: { at: number; places: ReadonlyMap<number, Place> }[] = []
  const isAfter = (x: Place, y: Place): boolean => {
    const at = x.findIndex((part, i) => part !== y[i])
    return at >= 0 && x[at]! > y[at]!
  }
  /** The rows nobody shows that stand past every shown one. */
  const pastShown = (places: ReadonlyMap<number, Place>): number[] => {
    const isShown = (n: number) => shown.includes(key(n))
    return [...places.keys()].filter(
      (n) =>
        !isShown(n) &&
        [...places].every(
          ([other, place]) => !isShown(other) || isAfter(places.get(n)!, place)
        )
    )
  }
  /** The read that proved the end, and the rows it should have brought. */
  let proof = { at: -1, missed: [] as number[] }
  const noteProof = () => {
    if (handle.getSnapshot().atEnd !== true) return
    // Коротка відповідь — доказ: за нею рядків немає.
    const at = Math.max(
      ...fake.log
        .filter(
          (read) =>
            isPage(read) &&
            read.response !== undefined &&
            (read.response as { rows: unknown[] }).rows.length <
              (read.query as { limit: number }).limit
        )
        .map(({ issuedAt }) => issuedAt)
    )
    if (at <= proof.at) return
    const then = history.filter((entry) => entry.at <= at).at(-1)!
    proof = { at, missed: pastShown(then.places) }
  }
  /**
   * The one row a whole re-read may leave unsaid (`client-data.md` «Відомі
   * обмеження», «Рядок за кінцем повного списку»): the end was proved, every page
   * is full, so the re-read asks for exactly as many rows as are shown, and the
   * row came to stand past all of them after the proof. One that stood there
   * already was lost by the proof itself. The model sends no signals. A change of
   * rights proves the end anew, so a list only the rights moved has no such row.
   */
  const isPastFullEnd = (n: number): boolean =>
    !isOnlyRights &&
    handle.getSnapshot().atEnd === true &&
    view().window!.pages.every(({ keys }) => keys.length >= PAGE) &&
    pastShown(placesNow()).includes(n) &&
    !proof.missed.includes(n)
  const unread = () =>
    keysIn(handle.getSnapshot()).filter((row) => cellOf(row) === NOT_READ)

  const held = (): string => {
    const s = view()
    return JSON.stringify([
      [...s.cells],
      [...s.placement],
      s.window,
      [...(s.snapshot?.cells ?? [])],
      [...(handle.getSnapshot().cells ?? [])],
    ])
  }
  let shown: readonly Key[] = []
  let chain: number | undefined
  /** A load the person asked for is under way. */
  let isRefreshing = false
  /** The name of each row as the list showed it last: its client and its number. */
  const seen = new Map<Key, { of: number; number: number }>()
  const checkNames = (at: string) => {
    for (const row of shown) {
      const name = cellOf(row)
      const now = typeof name === "string" ? owners.get(name) : undefined
      if (now === undefined) continue
      const before = seen.get(row)
      if (before?.of === now.of && now.number < before.number)
        fail("truth", `${at}: an older name came back`)
      seen.set(row, now)
    }
  }
  /** Every row is shown and the end proved: only a new chain takes that away. */
  let isWholeShown = false
  const check = (at: string) => {
    const memory = held()
    if (memory.includes("secret") || (!isGiven && memory.includes("-nm")))
      fail("leak", at)
    const snapshot = handle.getSnapshot()
    const now = keysIn(snapshot)
    if (new Set(now).size !== now.length) fail("rows", at)
    if (snapshot.chain === chain) {
      if (shown.some((row, i) => now[i] !== row)) fail("moved", at)
    } else {
      // Новий ланцюжок дає лише «оновити» людини.
      if (chain !== undefined && !isRefreshing) fail("moved", at)
      isWholeShown = false
    }
    if (snapshot.status !== "refreshing") isRefreshing = false
    isWholeShown ||= snapshot.atEnd === true && now.length === DEALS
    chain = snapshot.chain
    shown = now
    history.push({ at: fake.clock, places: placesNow() })
    noteProof()
    checkNames(at)
    if (now.some((row) => cellOf(row) === NO_ACCESS))
      foreignCounters.hiddenCell++
  }

  async function step(s: Step) {
    switch (s.t) {
      case "page":
        if (unread().length > 0) foreignCounters.pageOverUnreadRow++
        handle.loadAfter()
        break
      case "reread":
        void core.revalidate(DEAL, { visibleOnly: true })
        break
      case "refresh":
        isRefreshing = true
        isCalm = isOnlyRights = false
        handle.refresh()
        break
      case "touch": {
        fake.edit(DEAL, key(s.deal), { title: `t${++issued}` })
        await arrive(s.deal)
        break
      }
      case "move":
        isCalm = isOnlyRights = false
        clientOf.set(s.deal, s.client)
        fake.edit(DEAL, key(s.deal), { client: clientKey(s.client) })
        await arrive(s.deal)
        break
      case "rename": {
        if (s.client === SECRET) return
        isCalm = isOnlyRights = false
        const name = nextName(s.client, s.to)
        names.set(s.client, name)
        fake.edit(CLIENT, clientKey(s.client), { name })
        break
      }
      case "overtake": {
        // Край списку: наступна сторінка несе його ще раз, бо клітинку старить `touch`.
        const edge = [...clientOf.keys()].find((n) => key(n) === shown.at(-1))!
        const of = clientOf.get(edge)!
        if (of === null || of === SECRET) return
        // Рядок доходить іншим виглядом, у дорозі стоїть лише список.
        road.stops = (query) => "orderBy" in (query as object)
        await step({ t: "touch", deal: edge })
        await step({ t: "rename", client: of, to: s.to })
        const before = road.waiting.length
        await step({ t: "page" })
        road.stops = undefined
        if (road.waiting.length > before) {
          foreignCounters.overtaken++
          road.waiting.pop()!()
        }
        break
      }
      case "own": {
        const row = coreInternals(core).objects.get(DEAL)!.rows.get(key(s.deal))
        if (row === undefined) return
        isCalm = isOnlyRights = false
        if (s.isLate) fake.edit(DEAL, key(s.deal), { title: `t${++issued}` })
        core.update(
          DEAL,
          key(s.deal),
          { client: clientKey(s.client) },
          { expectedVersion: row.version }
        )
        await settle()
        if (handle.getSnapshot().rows.some(({ state }) => state === "conflict"))
          foreignCounters.refusedOwnEdit++
        // Що записано, каже сервер: стара база — відмова.
        takeClient(s.deal)
        break
      }
      case "rights": {
        if (isGiven === s.isGiven) return
        isCalm = false
        if (s.isGiven) foreignCounters.rightReturned++
        else {
          if (isWholeShown) foreignCounters.lossAtEnd++
          if (held().includes("-nm")) foreignCounters.lossWithValues++
          if (road.waiting.length > 0) foreignCounters.lossWithAnswerOnTheRoad++
        }
        isGiven = s.isGiven
        grant(
          fake,
          snapshotOf(isGiven ? [deals, kept, clients] : [deals, kept])
        )
        show()
        core.requestRights()
        break
      }
      case "stop":
        road.stops = s.isOn ? () => true : undefined
        break
      case "answer": {
        const [go] = road.waiting.splice(s.at % (road.waiting.length || 1), 1)
        go?.()
        break
      }
    }
    await settle()
  }

  /** The row comes to the store past the list. */
  async function arrive(n: number) {
    const other = core.view({ kind: "keys", object: DEAL, keys: [key(n)] })
    const unsubscribe = other.subscribe(() => {})
    await settle()
    other.refresh()
    await settle()
    unsubscribe()
  }

  /** The client of a deal as the row of the server has it now. */
  function takeClient(n: number) {
    const now = fake.row(DEAL, key(n))!.values.client
    const of = [...names.keys()].find((one) => clientKey(one) === now) ?? null
    const isNew = clientOf.get(n) !== of
    clientOf.set(n, of)
    return isNew
  }

  async function openRoad() {
    road.stops = undefined
    for (let i = 0; i < 20 && road.waiting.length > 0; i++) {
      for (const go of road.waiting.splice(0)) go()
      await settle()
    }
  }

  async function finish() {
    await openRoad()
    await settle()
    // Друга власна правка чекала, доки ключ тримала відповідь у дорозі, і дійшла
    // до сервера лише тепер: її крок бачив ще старий рядок.
    for (const n of [...clientOf.keys()])
      if (takeClient(n)) foreignCounters.queuedOwnEdit++
    check("the road is open")
    // Ніхто не просив перечитати: клітинки ядро дочитало саме.
    if (unread().length > 0) fail("unread", unread().join())
    // І кінця списку: хост сторінки за ним не попросить.
    if (isWholeShown && handle.getSnapshot().atEnd !== true)
      fail("rows", "the whole list is shown, and it waits for more")
    for (let i = 0; i < DEALS && handle.getSnapshot().atEnd === false; i++) {
      handle.loadAfter()
      await settle()
      check("to the end")
    }
    const told = handle.getSnapshot()
    if (isOnlyRights && !(told.hasNewRows || told.needsRefresh)) {
      const rows = keysIn(told)
      if (rows.length < DEALS) fail("rows", "the end of the list hides some")
      if (!isCalm) foreignCounters.rightsOnlyEnd++
    }
    await core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    check("the last re-read")
    const snapshot = handle.getSnapshot()
    const rows = keysIn(snapshot)
    for (let n = 1; n <= DEALS; n++) {
      if (rows.includes(key(n))) {
        if (cellOf(key(n)) !== expected(n))
          fail("truth", `${n}: ${String(cellOf(key(n)))}`)
      } else if (isCalm || !(snapshot.hasNewRows || snapshot.needsRefresh)) {
        // Рядок, що перейшов у прочитане, людині названо; мовчки — загублено.
        if (!isPastFullEnd(n)) fail("rows", `${n} is missing`)
        foreignCounters.pastFullEnd++
      }
    }
    if (!isCalm) return
    foreignCounters.calmEnd++
    if (snapshot.hasNewRows || snapshot.needsRefresh || snapshot.atEnd !== true)
      fail("rows", "the calm list asks for an update")
  }

  try {
    for (let n = 1; n < SECRET; n++) {
      // Назва четвертого клієнта порожня.
      names.set(n, n === 4 ? null : nextName(n, n * 10))
      addClient(fake, n, { org: n === KEPT ? S : T, name: names.get(n) })
    }
    names.set(SECRET, "secret")
    addClient(fake, SECRET, { org: LOST_ORG, name: "secret" })
    for (let n = 1; n <= DEALS; n++) {
      const of = n === DEALS ? null : ((n * 2) % SECRET) + 1
      clientOf.set(n, of)
      addDeal(fake, n, of)
    }
    grant(fake, snapshotOf([deals, kept, clients]))
    show()
    watch(handle)
    await settle()
    check("the first page")
    for (const [i, s] of steps.entries()) {
      await step(s)
      check(`step ${i} ${JSON.stringify(s)}`)
    }
    await finish()
  } finally {
    h.reads.stop()
    core.close("disposed")
  }
}
