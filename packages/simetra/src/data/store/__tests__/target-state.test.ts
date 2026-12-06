import { describe, expect, it } from "vitest"
import type { Evidence } from "../sync/evidence"
import { FLIGHT_KINDS, type FlightKind } from "../sync/flight-kinds"
import {
  addRequirement,
  takeRefresh,
  changeVisibility,
  createTargetState,
  derivedInputChanged,
  derivedNeedsRefresh,
  dropRequirementForDefect,
  inFlight,
  isVisible,
  liftWithAttempt,
  promisedFrom,
  releaseTarget,
  requirementOf,
  settleFlight,
  slotChanged,
  staleComposition,
  startFlight,
  type Requirement,
  type SectionProof,
  type SettleInput,
  type SlotChange,
  type TargetState,
} from "../sync/target-state"
import { SETTLE_OUTCOMES, type SettleOutcome } from "../sync/vocabulary"

const composition = (since: number): Requirement => ({
  kind: "composition-unconfirmed",
  since,
})
const behind = (since: number, barrier = false): Requirement => ({
  kind: "target-behind-header",
  since,
  barrier,
  tried: undefined,
})
const ownerHeader = (since: number, mark = 1): Requirement => ({
  kind: "owner-header",
  since,
  mark,
  tried: undefined,
})

const started = (epoch: number): Evidence => ({
  kind: "session-start",
  epoch,
})

const settle = (over: Partial<SettleInput> = {}): SettleInput => ({
  outcome: "applied",
  flight: "load",
  evidence: started(10),
  own: true,
  startedAt: 100,
  ...over,
})

const withReqs = (...reqs: Requirement[]): TargetState =>
  reqs.reduce(addRequirement, createTargetState())

const kinds = (s: TargetState) => s.requirements.map((r) => r.kind)

describe("TargetState: політ осів — вимоги", () => {
  it("лише застосоване читання знімає вимоги; решта наслідків — ні", () => {
    for (const outcome of SETTLE_OUTCOMES) {
      const state = withReqs(composition(5), behind(5), ownerHeader(5))
      const next = settleFlight(
        state,
        settle({
          outcome,
          carriedHeader: true,
          evidence: started(10),
        })
      )
      expect(kinds(next).length, outcome).toBe(outcome === "applied" ? 0 : 3)
    }
  })

  it("склад: завантаження й перечитування знімають, сторінка, ключі, службове — ні", () => {
    const lifted: Record<FlightKind, boolean> = {
      load: true,
      reread: true,
      page: false,
      keys: false,
      service: false,
    }
    for (const flight of FLIGHT_KINDS) {
      const next = settleFlight(withReqs(composition(5)), settle({ flight }))
      expect(
        requirementOf(next, "composition-unconfirmed") === undefined,
        flight
      ).toBe(lifted[flight])
    }
  })

  it("склад: чужий політ вимоги не знімає", () => {
    const next = settleFlight(withReqs(composition(5)), settle({ own: false }))
    expect(kinds(next)).toEqual(["composition-unconfirmed"])
  })

  it("старт рівно since знімає, since − 1 — ні (усі три види)", () => {
    const state = withReqs(composition(7), behind(7), ownerHeader(7))
    const at = settleFlight(
      state,
      settle({ evidence: started(7), carriedHeader: true })
    )
    expect(kinds(at)).toEqual([])
    const before = settleFlight(
      state,
      settle({ evidence: started(6), carriedHeader: true })
    )
    expect(kinds(before).sort()).toEqual([
      "composition-unconfirmed",
      "owner-header",
      "target-behind-header",
    ])
  })

  it("доказ без старту (версія рядка, службовий) вимог виглядів не знімає", () => {
    const rowVersion: Evidence = {
      kind: "row-version",
      versionEpoch: null,
      version: 3,
    }
    for (const evidence of [
      rowVersion,
      { kind: "service-sent", epoch: 50 } as const,
    ])
      expect(
        kinds(settleFlight(withReqs(composition(1)), settle({ evidence })))
      ).toEqual(["composition-unconfirmed"])
  })

  it("шапка: завантаження цілі знімає; перечитування картки — ні", () => {
    const state = withReqs(behind(5))
    expect(kinds(settleFlight(state, settle({ flight: "load" })))).toEqual([])
    expect(kinds(settleFlight(state, settle({ flight: "reread" })))).toEqual([
      "target-behind-header",
    ])
  })

  it("шапка: збій і відкинуте власного завантаження вимоги не знімають, а пам'ятають ревізію й епоху старту спроби", () => {
    const state = withReqs(behind(5))
    for (const outcome of ["failed", "discarded-by-epoch"] as SettleOutcome[]) {
      const next = settleFlight(
        state,
        settle({
          outcome,
          evidence: undefined,
          headerRevision: 4,
          epoch: 7,
        })
      )
      expect(next.requirements).toEqual([
        { ...behind(5), tried: { revision: 4, start: 7 } },
      ])
    }
  })

  it("шапка: спроба не пам'ятається, коли її не власний політ, не завантаження чи вимога бар'єра; повторна постановка її не забуває", () => {
    const failed = (over: Partial<SettleInput>) =>
      settle({
        outcome: "failed",
        evidence: undefined,
        headerRevision: 4,
        epoch: 7,
        ...over,
      })
    expect(
      settleFlight(withReqs(behind(5)), failed({ own: false })).requirements
    ).toEqual([behind(5)])
    expect(
      settleFlight(withReqs(behind(5)), failed({ flight: "reread" }))
        .requirements
    ).toEqual([behind(5)])
    expect(
      settleFlight(withReqs(behind(5, true)), failed({})).requirements
    ).toEqual([behind(5, true)])
    const tried = settleFlight(withReqs(behind(5)), failed({}))
    expect(addRequirement(tried, behind(6)).requirements).toEqual([
      { ...behind(6), tried: { revision: 4, start: 7 } },
    ])
  })

  it("шапка власника: збій і відкинуте власного завантаження пам'ятають епоху старту спроби й вимоги не знімають; чужий політ, перечитування й успіх — ні", () => {
    const failed = (over: Partial<SettleInput>) =>
      settle({
        outcome: "failed",
        evidence: undefined,
        carriedHeader: true,
        epoch: 7,
        ...over,
      })
    for (const outcome of ["failed", "discarded-by-epoch"] as SettleOutcome[])
      expect(
        settleFlight(withReqs(ownerHeader(5)), failed({ outcome })).requirements
      ).toEqual([{ ...ownerHeader(5), tried: 7 }])
    expect(
      settleFlight(withReqs(ownerHeader(5)), failed({ own: false }))
        .requirements
    ).toEqual([ownerHeader(5)])
    expect(
      settleFlight(withReqs(ownerHeader(5)), failed({ flight: "keys" }))
        .requirements
    ).toEqual([ownerHeader(5)])
    // Повторна позначка тієї самої вимоги зсуває `since` і не забуває спроби.
    const tried = settleFlight(withReqs(ownerHeader(5)), failed({}))
    expect(addRequirement(tried, ownerHeader(9)).requirements).toEqual([
      { ...ownerHeader(9), tried: 7 },
    ])
  })

  it("шапка від бар'єра: знімає перечитування, завантаження — ні", () => {
    const state = withReqs(behind(5, true))
    expect(kinds(settleFlight(state, settle({ flight: "reread" })))).toEqual([])
    expect(kinds(settleFlight(state, settle({ flight: "load" })))).toEqual([
      "target-behind-header",
    ])
  })

  it("шапка: чужий політ знімає, лише коли покриває ключ шапки й ціль повна", () => {
    const state = withReqs(behind(5))
    const other = { own: false, flight: "keys" as const }
    expect(
      kinds(
        settleFlight(
          state,
          settle({ ...other, coversHeader: true, complete: true })
        )
      )
    ).toEqual([])
    expect(
      kinds(
        settleFlight(
          state,
          settle({ ...other, coversHeader: true, complete: false })
        )
      )
    ).toEqual(["target-behind-header"])
    expect(
      kinds(
        settleFlight(
          state,
          settle({ ...other, coversHeader: false, complete: true })
        )
      )
    ).toEqual(["target-behind-header"])
    // Перечитування картки — власний політ: (б) на нього не поширюється.
    expect(
      kinds(
        settleFlight(
          state,
          settle({ flight: "reread", coversHeader: true, complete: true })
        )
      )
    ).toEqual(["target-behind-header"])
  })

  it("шапка власника: знімає завантаження й перечитування ТЧ з частиною шапки (спека §5.2 «шапка власника», §5.14 рядок 22)", () => {
    const state = withReqs(ownerHeader(5))
    expect(kinds(settleFlight(state, settle()))).toEqual(["owner-header"])
    // Рядок 22: кожне читання ТЧ несе шапку, тож перечитування — теж доказ.
    expect(
      kinds(
        settleFlight(state, settle({ flight: "reread", carriedHeader: true }))
      )
    ).toEqual([])
    expect(kinds(settleFlight(state, settle({ carriedHeader: true })))).toEqual(
      []
    )
    expect(
      kinds(
        settleFlight(state, settle({ flight: "keys", carriedHeader: true }))
      )
    ).toEqual(["owner-header"])
  })

  it("вимога, що стала після старту польоту, лишається", () => {
    const next = settleFlight(
      withReqs(composition(11)),
      settle({ evidence: started(10) })
    )
    expect(kinds(next)).toEqual(["composition-unconfirmed"])
  })
})

describe("TargetState: політ осів — доказ, строк, місце польоту", () => {
  it("відкинуте й збій доказу не пишуть, readRevision не рухають", () => {
    for (const outcome of ["discarded-by-epoch", "failed"] as SettleOutcome[]) {
      const next = settleFlight(
        createTargetState(),
        settle({ outcome, evidence: undefined, headerRevision: 4 })
      )
      expect(next.okReadEpoch).toBeUndefined()
      expect(next.readRevision).toBeUndefined()
      expect(next.refreshedAt).toBeUndefined()
    }
  })

  it("застосоване завантаження пише доказ і строк; пізніше осіле раніше стартоване не зсуває назад доказу шапки", () => {
    const first = settleFlight(
      createTargetState(),
      settle({
        evidence: started(20),
        headerRevision: 7,
        sectionRead: 20,
        startedAt: 200,
      })
    )
    expect(first).toMatchObject({
      okReadEpoch: 20,
      readStart: 20,
      readRevision: 7,
      sectionRead: 20,
      refreshedAt: 200,
    })
    const later = settleFlight(
      first,
      settle({
        evidence: started(15),
        headerRevision: 3,
        sectionRead: 15,
        startedAt: 210,
      })
    )
    // Доказ складу й звіт запису ТЧ — останнього застосованого, як на `main`
    // (рішення архітекторки 26.11, F3, F4): вони можуть піти назад.
    expect(later).toMatchObject({
      okReadEpoch: 15,
      readStart: 20,
      readRevision: 7,
      sectionRead: 15,
    })
  })

  it("звіт запису ТЧ пишеться й за збою застосування; без звіту sectionRead не рухається", () => {
    const failed = settleFlight(
      createTargetState(),
      settle({
        outcome: "failed",
        evidence: undefined,
        applyFailed: true,
        sectionRead: 12,
      })
    )
    expect(failed.sectionRead).toBe(12)
    expect(failed.okReadEpoch).toBeUndefined()
    expect(settleFlight(failed, settle({ flight: "reread" })).sectionRead).toBe(
      12
    )
    expect(
      settleFlight(failed, settle({ flight: "reread", sectionRead: 14 }))
        .sectionRead
    ).toBe(14)
  })

  it("перечитування не пише readRevision", () => {
    const next = settleFlight(
      createTargetState(),
      settle({ flight: "reread", headerRevision: 7 })
    )
    expect(next.readRevision).toBeUndefined()
    expect(next.okReadEpoch).toBe(10)
  })

  it("доказ шапки власника пише лише завантаження з частиною шапки", () => {
    expect(
      settleFlight(createTargetState(), settle()).ownerHeaderRead
    ).toBeUndefined()
    expect(
      settleFlight(createTargetState(), settle({ carriedHeader: true }))
        .ownerHeaderRead
    ).toBe(10)
  })

  it("збій рахує паузу за правилом виду; успіх скидає", () => {
    const base = createTargetState()
    const failed = (s: TargetState, over: Partial<SettleInput>) =>
      settleFlight(
        s,
        settle({ outcome: "failed", evidence: undefined, ...over })
      )
    expect(failed(base, {})).toMatchObject({
      failures: 1,
      failedAt: 100,
    })
    expect(failed(base, { flight: "page" }).failures).toBe(0)
    expect(failed(base, { flight: "reread" }).failures).toBe(1)
    const reset = settleFlight(failed(base, {}), settle())
    expect(reset).toMatchObject({ failures: 0, failedAt: undefined })
  })

  const cause = { reason: "mount" } as const
  const loading = () =>
    startFlight(createTargetState(), { kind: "load", epoch: 10, cause })
  const discardedInput = (over: Partial<SettleInput> = {}) =>
    settle({ outcome: "discarded-by-epoch", evidence: undefined, ...over })

  // Місце польоту (рішення архітекторки 26.11, F1): осідання його не звільняє;
  // моменти `main` — перехід «місце польоту змінилось».
  const attempt = (s: TargetState, epoch: number, over = {}) =>
    startFlight(s, {
      kind: "load",
      epoch,
      cause: { reason: "retry" },
      retry: true,
      ...over,
    })

  it("кінець паузи лишає наступника, поставленого в ній; губить його лише дефект самотесту", () => {
    const paused = slotChanged(attempt(loading(), 10), {
      kind: "paused",
      retryAt: 400,
    })
    const queued = startFlight(paused, {
      kind: "load",
      cause: { reason: "user" },
    })
    expect(queued.trailing).toEqual({ reason: "user" })
    expect(slotChanged(queued, { kind: "pause-ended" })).toMatchObject({
      retryAt: undefined,
      trailing: { reason: "user" },
    })
    expect(
      slotChanged(queued, { kind: "pause-ended", dropsTrailing: true })
    ).toMatchObject({ retryAt: undefined, trailing: undefined })
  })

  it("відкинуте завантаження з паузою тримає політ, повтор і кінець ланцюга знімають", () => {
    const discarded = settleFlight(attempt(loading(), 10), discardedInput())
    expect(discarded).toMatchObject({ flight: 1, retryAt: undefined })
    const paused = slotChanged(discarded, { kind: "paused", retryAt: 400 })
    expect(paused).toMatchObject({ flight: 1, retryAt: 400 })
    expect(inFlight(paused)).toBe(true)
    const woke = slotChanged(paused, { kind: "pause-ended" })
    expect(woke).toMatchObject({ flight: 1, retryAt: undefined })
    const retried = attempt(paused, 20, { headerRevision: 9 })
    expect(retried).toMatchObject({
      gen: 1,
      flight: 1,
      flightEpoch: 20,
      flightRevision: 9,
      flightCause: cause,
      retryAt: undefined,
      trailing: undefined,
      answerPending: true,
    })
    const queued = startFlight(paused, {
      kind: "load",
      epoch: 21,
      cause: { reason: "user" },
    })
    expect(
      startFlight(queued, { kind: "load", epoch: 22, cause, retry: true })
        .trailing
    ).toEqual({ reason: "user" })
    const settled = settleFlight(retried, settle())
    expect(settled).toMatchObject({ flight: 1, answerPending: true })
    const answered = slotChanged(settled, { kind: "answered" })
    expect(answered).toMatchObject({ flight: 1, answerPending: false })
    const end = slotChanged(answered, { kind: "freed", alive: true })
    expect(end).toMatchObject({
      flight: undefined,
      flightCause: undefined,
      retryAt: undefined,
      flightEpoch: 20,
    })
    expect(inFlight(end)).toBe(false)
  })

  it("жоден наслідок осідання місця польоту не звільняє й паузи не ставить", () => {
    for (const flight of ["load", "page", "reread", "keys", "service"] as const)
      for (const outcome of SETTLE_OUTCOMES) {
        const paused = slotChanged(attempt(loading(), 10), {
          kind: "paused",
          retryAt: 400,
        })
        const next = settleFlight(
          paused,
          settle({
            flight,
            outcome,
            evidence: outcome === "applied" ? started(10) : undefined,
          })
        )
        expect(next.flight, `${flight} ${outcome}`).toBe(1)
        expect(next.retryAt, `${flight} ${outcome}`).toBe(400)
        expect(next.rereadEpochs, `${flight} ${outcome}`).toEqual([])
      }
  })

  it("кінець ланцюга: черга живої цілі забирається, мертвої — лишається; перевірка — завжди", () => {
    const why = { reason: "retry", site: "R16" } as const
    let s = startFlight(loading(), { kind: "load", epoch: 11, cause })
    s = slotChanged(s, { kind: "recheck", why })
    s = slotChanged(s, { kind: "paused", retryAt: 7 })
    expect(slotChanged(s, { kind: "freed", alive: true })).toMatchObject({
      flight: undefined,
      flightCause: undefined,
      retryAt: undefined,
      trailing: undefined,
      recheck: undefined,
    })
    expect(slotChanged(s, { kind: "freed", alive: false })).toMatchObject({
      flight: undefined,
      retryAt: undefined,
      trailing: cause,
      recheck: undefined,
    })
  })

  it("епоху перечитування знімає прихід відповідей, а не осідання; місце завантаження стоїть", () => {
    let s = loading()
    s = startFlight(s, { kind: "reread", epoch: 10, cause })
    s = startFlight(s, { kind: "reread", epoch: 10, cause })
    s = settleFlight(s, discardedInput({ flight: "reread" }))
    expect(s.rereadEpochs).toEqual([10, 10])
    s = slotChanged(s, { kind: "reread-ended", epoch: 10 })
    expect(s.rereadEpochs).toEqual([10])
    expect(slotChanged(s, { kind: "reread-ended", epoch: 99 })).toBe(s)
    expect(inFlight(slotChanged(s, { kind: "reread-ended", epoch: 10 }))).toBe(
      true
    )
  })

  it("заступлення: покоління зростає, запит стає в чергу, місце стоїть", () => {
    const flying = attempt(loading(), 10)
    const next = startFlight(flying, {
      kind: "load",
      cause: { reason: "mount" },
      supersede: true,
    })
    expect(next).toMatchObject({
      gen: 2,
      flight: 1,
      trailing: { reason: "mount" },
      answerPending: true,
    })
    expect(
      startFlight(next, {
        kind: "load",
        cause: { reason: "user" },
        supersede: true,
      })
    ).toMatchObject({ gen: 3, flight: 1, trailing: { reason: "mount" } })
  })

  it("старт спроби доказу шапки не пише: ревізію шапки лише несе запис польоту (рядок 20)", () => {
    const started = attempt(loading(), 10, { headerRevision: 4 })
    expect(started).toMatchObject({
      flightRevision: 4,
      readRevision: undefined,
      readStart: undefined,
    })
  })

  it("місце польоту займають без епохи: епоху старту дає перша спроба", () => {
    const first = attempt(loading(), 10)
    const freed = slotChanged(first, { kind: "freed", alive: true })
    const next = startFlight(freed, { kind: "load", cause })
    expect(next).toMatchObject({ gen: 2, flight: 2, flightEpoch: 10 })
    expect(attempt(next, 12).flightEpoch).toBe(12)
    expect(() =>
      startFlight(createTargetState(), { kind: "reread", cause })
    ).toThrow("epoch")
  })

  it("перевірка й хвіст: перші лишаються; чекачі розбуджуються разом", () => {
    const one = { reason: "retry", site: "R16" } as const
    const two = { reason: "retry", site: "R18" } as const
    let s = slotChanged(createTargetState(), { kind: "recheck", why: one })
    s = slotChanged(s, { kind: "recheck", why: two })
    expect(s.recheck).toEqual(one)
    const tail = Promise.resolve()
    s = slotChanged(s, { kind: "tail", tail })
    s = slotChanged(s, { kind: "tail", tail: Promise.resolve() })
    expect(s.rereadTail).toBe(tail)
    expect(
      slotChanged(s, { kind: "tail", tail: undefined }).rereadTail
    ).toBeUndefined()
    const waiter = () => undefined
    s = slotChanged(s, { kind: "waiter", waiter })
    s = slotChanged(s, { kind: "waiter", waiter })
    expect(s.rereadWaiters).toEqual([waiter, waiter])
    expect(
      slotChanged(s, { kind: "waiter", waiter: undefined }).rereadWaiters
    ).toEqual([])
  })

  it("перехід місця польоту змінює лише поля місця й черги: не вимоги, не докази, не ревізію", () => {
    let s = addRequirement(attempt(loading(), 10), composition(1))
    s = settleFlight(s, settle({ evidence: started(10), sectionRead: 10 }))
    s = startFlight(s, { kind: "reread", epoch: 1, cause })
    s = slotChanged(s, { kind: "paused", retryAt: 5 })
    const slot = new Set([
      "flight",
      "flightCause",
      "flightRevision",
      "retryAt",
      "recheck",
      "trailing",
      "rereadEpochs",
      "answerPending",
      "rereadTail",
      "rereadWaiters",
    ])
    const changes: readonly SlotChange[] = [
      { kind: "freed", alive: true },
      { kind: "reread-ended", epoch: 1 },
      { kind: "answered" },
      { kind: "paused", retryAt: 1 },
      { kind: "pause-ended" },
      { kind: "recheck", why: { reason: "retry", site: "R16" } },
      { kind: "tail", tail: Promise.resolve() },
      { kind: "waiter", waiter: () => undefined },
    ]
    for (const change of changes) {
      const next = slotChanged(s, change)
      const moved = (Object.keys(s) as (keyof TargetState)[]).filter(
        (k) => next[k] !== s[k]
      )
      expect(moved.length, change.kind).toBeGreaterThan(0)
      expect(
        moved.filter((k) => !slot.has(k)),
        change.kind
      ).toEqual([])
    }
  })

  it("чужий політ не чіпає місця польоту, паузи, доказу й строку", () => {
    const base = slotChanged(attempt(loading(), 10), {
      kind: "paused",
      retryAt: 400,
    })
    for (const outcome of SETTLE_OUTCOMES) {
      for (const flight of ["load", "keys", "reread"] as const) {
        const next = settleFlight(
          base,
          settle({ own: false, flight, outcome, sectionRead: 3 })
        )
        expect(next, `${flight} ${outcome}`).toEqual(base)
      }
    }
  })

  it("збій застосування відповіді паузи збоїв не рахує, збій читання — рахує з часом старту", () => {
    const base = createTargetState()
    const failed = (over: Partial<SettleInput>) =>
      settleFlight(
        base,
        settle({
          outcome: "failed",
          evidence: undefined,
          startedAt: 77,
          ...over,
        })
      )
    expect(failed({ applyFailed: true }).failures).toBe(0)
    expect(failed({ applyFailed: true, flight: "reread" }).failures).toBe(0)
    expect(failed({})).toMatchObject({ failures: 1, failedAt: 77 })
  })

  it("дефект самотесту знімає вимогу без доказу; робочий шлях — ні", () => {
    const s = withReqs(composition(5), behind(5))
    const dropped = dropRequirementForDefect(s, "composition-unconfirmed")
    expect(kinds(dropped)).toEqual(["target-behind-header"])
    expect(dropped.revision).toBe(s.revision + 1)
    expect(kinds(settleFlight(s, settle({ evidence: started(4) })))).toEqual([
      "composition-unconfirmed",
      "target-behind-header",
    ])
  })
})

describe("TargetState: політ стартував", () => {
  const cause = { reason: "mount" } as const

  it("друге завантаження зливається в чергу з причиною першого запиту", () => {
    const one = startFlight(createTargetState(), {
      kind: "load",
      epoch: 1,
      cause,
    })
    const two = startFlight(one, {
      kind: "load",
      epoch: 2,
      cause: { reason: "user" },
    })
    const three = startFlight(two, {
      kind: "load",
      epoch: 3,
      cause: { reason: "retry" },
    })
    expect(three).toMatchObject({ flight: 1, flightEpoch: 1, gen: 1 })
    expect(three.trailing).toEqual({ reason: "user" })
  })

  it("наступне завантаження поза польотом споживає чергу", () => {
    const one = startFlight(createTargetState(), {
      kind: "load",
      epoch: 1,
      cause,
    })
    const queued = startFlight(one, { kind: "load", epoch: 2, cause })
    const idle = slotChanged(settleFlight(queued, settle()), {
      kind: "freed",
      alive: true,
    })
    const next = startFlight(idle, { kind: "load", epoch: 5, cause })
    expect(next).toMatchObject({
      gen: 2,
      flight: 2,
      flightEpoch: 5,
      trailing: undefined,
    })
  })

  it("системні перечитування летять разом; їхні епохи рахують у польоті й обіцянці", () => {
    let s = startFlight(createTargetState(), {
      kind: "reread",
      epoch: 4,
      cause,
    })
    s = startFlight(s, { kind: "reread", epoch: 6, cause })
    expect(s.rereadEpochs).toEqual([4, 6])
    expect(inFlight(s)).toBe(true)
    expect(promisedFrom(s, 6)).toBe(true)
    expect(promisedFrom(s, 7)).toBe(false)
  })

  it("сторінка стану цілі не міняє", () => {
    const s = createTargetState()
    expect(startFlight(s, { kind: "page", epoch: 1, cause })).toEqual(s)
  })

  it("службова частина пішла: строк — від миті відправки за будь-якого наслідку; осідання його не зсуває назад", () => {
    const service = { kind: "service", cause } as const
    const flying = startFlight(createTargetState(), { ...service, epoch: 3 })
    expect(flying).toMatchObject({ flight: 1, flightEpoch: 3 })
    expect(flying.refreshedAt).toBeUndefined()
    const sent = startFlight(flying, {
      ...service,
      retry: true,
      epoch: 3,
      sentAt: 500,
    })
    expect(sent).toMatchObject({
      flight: 1,
      flightEpoch: 3,
      refreshedAt: 500,
      answerPending: true,
    })
    const evidence = { kind: "service-sent", epoch: 3 } as const
    // Збій строку не відкочує й паузи не рахує (службове до SK-4).
    const failed = settleFlight(
      sent,
      settle({ outcome: "failed", flight: "service", evidence, startedAt: 500 })
    )
    expect(failed).toMatchObject({ refreshedAt: 500, failures: 0 })
    // Повторна відправка тієї самої спроби (запит, розбитий після відмови
    // мапінгу) зсуває строк уперед.
    expect(
      startFlight(sent, { ...service, retry: true, epoch: 3, sentAt: 700 })
    ).toMatchObject({ refreshedAt: 700, flightEpoch: 3 })
    // Спроба без `sentAt` строку не чіпає.
    expect(
      startFlight(sent, { ...service, retry: true, epoch: 3 }).refreshedAt
    ).toBe(500)
  })

  it("мить відправки має лише спроба службового польоту", () => {
    const flying = startFlight(createTargetState(), {
      kind: "load",
      epoch: 1,
      cause,
    })
    expect(() =>
      startFlight(flying, { kind: "load", cause, retry: true, sentAt: 5 })
    ).toThrow("service")
    expect(() =>
      startFlight(flying, { kind: "service", cause, sentAt: 5 })
    ).toThrow("service")
  })

  it("черга й хвіст перечитування обіцяють будь-яку епоху", () => {
    const flying = startFlight(createTargetState(), {
      kind: "load",
      epoch: 1,
      cause,
    })
    expect(promisedFrom(flying, 1)).toBe(true)
    expect(promisedFrom(flying, 2)).toBe(false)
    expect(
      promisedFrom(startFlight(flying, { kind: "load", epoch: 2, cause }), 99)
    ).toBe(true)
  })
})

describe("TargetState: вимоги, видимість, ревізія", () => {
  it("вимога того самого виду не знижується; різні ідентифікатори позначки — нова вимога", () => {
    let s = withReqs(composition(5), composition(3))
    expect(requirementOf(s, "composition-unconfirmed")?.since).toBe(5)
    s = withReqs(ownerHeader(5, 1), ownerHeader(8, 1))
    expect(s.requirements).toEqual([ownerHeader(8, 1)])
    s = withReqs(ownerHeader(5, 1), ownerHeader(2, 2))
    expect(s.requirements).toEqual([ownerHeader(2, 2)])
  })

  it("знімок прав: злиття бере раніший строк і бюджет нової вимоги (Р-B62-7)", () => {
    const rights = (since: number, due: number | undefined, attempt = 0) =>
      ({ kind: "rights-unconfirmed", since, due, attempt }) as const
    // Потік сигналів: строк не відсувається пізнішою вимогою.
    expect(withReqs(rights(5, 1000), rights(6, 1800)).requirements).toEqual([
      rights(6, 1000),
    ])
    // Раніший строк нової вимоги перемагає (осідання кореня — `due = now`).
    expect(withReqs(rights(5, 1800), rights(6, 1000)).requirements).toEqual([
      rights(6, 1000),
    ])
    // Бюджет — нової: повтор стоячої не переживає нової постановки.
    expect(withReqs(rights(5, 900, 3), rights(6, 1800)).requirements).toEqual([
      rights(6, 900),
    ])
    // Стояча без строку (бюджет вичерпано) — строк нової.
    expect(
      withReqs(rights(5, undefined, 4), rights(6, 1800)).requirements
    ).toEqual([rights(6, 1800)])
  })

  it("знімок прав: позначку поновлення токенів злиття не губить, а знімає лише її взяття (Р-B62-8)", () => {
    const marked = {
      kind: "rights-unconfirmed",
      since: 5,
      due: 1000,
      attempt: 0,
      refreshTokens: true,
    } as const
    const plain = {
      kind: "rights-unconfirmed",
      since: 6,
      due: 900,
      attempt: 0,
    } as const
    for (const order of [
      [marked, plain],
      [plain, marked],
    ]) {
      const s = withReqs(...order)
      expect(requirementOf(s, "rights-unconfirmed")?.refreshTokens).toBe(true)
      const taken = takeRefresh(s)
      expect(taken.requirements).toEqual([
        { kind: "rights-unconfirmed", since: 6, due: 900, attempt: 0 },
      ])
      expect(takeRefresh(taken)).toBe(taken)
    }
  })

  it("злиття бар'єра й шапки лишає бар'єр: завантаження не знімає, перечитування знімає", () => {
    for (const order of [
      [behind(5, true), behind(6, false)],
      [behind(5, false), behind(6, true)],
    ]) {
      const s = withReqs(...order)
      expect(s.requirements).toEqual([behind(6, true)])
      expect(kinds(settleFlight(s, settle({ flight: "load" })))).toEqual([
        "target-behind-header",
      ])
      expect(kinds(settleFlight(s, settle({ flight: "reread" })))).toEqual([])
    }
  })

  it("ревізію рухає вимога складу, доказ складу й видимість за вимоги; вимоги рядків — ні", () => {
    const s0 = createTargetState()
    expect(addRequirement(s0, behind(1)).revision).toBe(0)
    expect(addRequirement(s0, ownerHeader(1)).revision).toBe(0)
    const s1 = addRequirement(s0, composition(1))
    expect(s1.revision).toBe(1)
    expect(addRequirement(s1, composition(1)).revision).toBe(1)
    expect(changeVisibility(s1, { subscribers: 1 }).revision).toBe(2)
    // видимість без вимоги складу ревізії не рухає
    expect(changeVisibility(s0, { subscribers: 1 }).revision).toBe(0)
    expect(changeVisibility(s0, { visible: false }).revision).toBe(0)
    // знята вимога й новий доказ — вхід похідних
    const lifted = settleFlight(s1, settle({ evidence: started(4) }))
    expect(lifted.revision).toBe(s1.revision + 1)
    expect(settleFlight(s0, settle({ evidence: started(4) })).revision).toBe(1)
    expect(
      settleFlight(s0, settle({ outcome: "failed", evidence: undefined }))
        .revision
    ).toBe(0)
  })

  it("шостий перехід рухає лише ревізію; tab-hidden без вимоги складу — ні", () => {
    const s0 = createTargetState()
    expect(derivedInputChanged(s0, "tab-hidden")).toBe(s0)
    for (const c of ["channel", "registry-flag", "affected"] as const) {
      const next = derivedInputChanged(s0, c)
      expect(next).toEqual({ ...s0, revision: 1 })
    }
    const s1 = addRequirement(s0, composition(1))
    expect(derivedInputChanged(s1, "tab-hidden")).toEqual({
      ...s1,
      revision: s1.revision + 1,
    })
  })

  it("ефективна видимість: явна, інакше є підписники", () => {
    let s = createTargetState()
    expect(isVisible(s)).toBe(false)
    s = changeVisibility(s, { subscribers: 2 })
    expect(isVisible(s)).toBe(true)
    s = changeVisibility(s, { visible: false })
    expect(isVisible(s)).toBe(false)
    s = changeVisibility(s, { visible: undefined })
    expect(isVisible(s)).toBe(true)
    s = changeVisibility(s, { visible: true, subscribers: 0 })
    expect(isVisible(s)).toBe(true)
  })

  it("ціль відпущено: черга й чекачі відпадають, вимоги лишаються", () => {
    const s = startFlight(
      startFlight(withReqs(composition(1), behind(1)), {
        kind: "load",
        epoch: 1,
        cause: { reason: "mount" },
      }),
      {
        kind: "load",
        epoch: 2,
        cause: { reason: "user" },
      }
    )
    const r = releaseTarget(
      changeVisibility(
        slotChanged(s, { kind: "waiter", waiter: () => undefined }),
        { subscribers: 1 }
      )
    )
    expect(r).toMatchObject({
      trailing: undefined,
      subscribers: 0,
      rereadWaiters: [],
    })
    expect(kinds(r).sort()).toEqual([
      "composition-unconfirmed",
      "target-behind-header",
    ])
  })
})

describe("TargetState: похідні", () => {
  it("staleComposition читає лише вимогу складу й запит каналу", () => {
    const never = () => false
    expect(staleComposition(withReqs(behind(1), ownerHeader(1)), never)).toBe(
      false
    )
    expect(staleComposition(withReqs(composition(1)), never)).toBe(true)
    const asked: number[] = []
    const unproven = (read: number) => (asked.push(read), true)
    expect(staleComposition(createTargetState(), unproven)).toBe(true)
    expect(asked).toEqual([-1])
    const proven = settleFlight(
      createTargetState(),
      settle({ evidence: started(9) })
    )
    asked.length = 0
    staleComposition(proven, unproven)
    expect(asked).toEqual([9])
  })

  it("похідна needsRefresh: вимога складу й невидима ціль чи прихована вкладка", () => {
    const s = withReqs(composition(1))
    expect(derivedNeedsRefresh(s, false)).toBe(true)
    expect(
      derivedNeedsRefresh(changeVisibility(s, { subscribers: 1 }), false)
    ).toBe(false)
    expect(
      derivedNeedsRefresh(changeVisibility(s, { subscribers: 1 }), true)
    ).toBe(true)
    expect(derivedNeedsRefresh(withReqs(behind(1), ownerHeader(1)), true)).toBe(
      false
    )
  })

  it("«у польоті» залежить від місця польоту, не від паузи", () => {
    const flying = startFlight(createTargetState(), {
      kind: "load",
      epoch: 1,
      cause: { reason: "mount" },
    })
    expect(inFlight(flying)).toBe(true)
    expect(inFlight({ ...flying, retryAt: 5 })).toBe(true)
    expect(inFlight(createTargetState())).toBe(false)
  })
})

describe("TargetState: дрібні гарантії переходів", () => {
  const cause = { reason: "mount" } as const
  const why = { reason: "retry", site: "R18" } as const

  it("ціль відпущено чистить хвіст, перевірку, паузу, чекачів", () => {
    let s = startFlight(createTargetState(), { kind: "load", epoch: 1, cause })
    s = slotChanged(s, { kind: "recheck", why })
    s = slotChanged(s, { kind: "tail", tail: Promise.resolve() })
    s = slotChanged(s, { kind: "waiter", waiter: () => undefined })
    s = slotChanged(s, { kind: "paused", retryAt: 5 })
    const r = releaseTarget(s)
    expect(r).toMatchObject({
      rereadTail: undefined,
      recheck: undefined,
      retryAt: undefined,
      rereadWaiters: [],
    })
  })

  it("старт завантаження знімає паузу", () => {
    const s = { ...createTargetState(), retryAt: 5 }
    expect(
      startFlight(s, { kind: "load", epoch: 1, cause }).retryAt
    ).toBeUndefined()
  })

  it("перечитування відкладеної перевірки не споживає; перша відкладена зберігається", () => {
    let s = startFlight(createTargetState(), { kind: "load", epoch: 1, cause })
    s = slotChanged(s, { kind: "recheck", why })
    s = slotChanged(s, {
      kind: "recheck",
      why: { reason: "retry", site: "R16" },
    })
    expect(s.recheck).toEqual(why)
    expect(startFlight(s, { kind: "reread", epoch: 3, cause }).recheck).toEqual(
      why
    )
    expect(
      startFlight(createTargetState(), { kind: "reread", epoch: 3, cause })
        .recheck
    ).toBeUndefined()
  })

  it("ownerHeaderRead іде вперед; без звіту ТЧ sectionRead не пишеться", () => {
    let s = settleFlight(
      createTargetState(),
      settle({ evidence: started(20), carriedHeader: true, headerRevision: 1 })
    )
    s = settleFlight(
      s,
      settle({ evidence: started(15), carriedHeader: true, headerRevision: 1 })
    )
    expect(s.ownerHeaderRead).toBe(20)
    expect(s.sectionRead).toBeUndefined()
  })
})

describe("TargetState: ТЧ підтверджено перед записом (§5.2, Р1 06.12)", () => {
  const confirm = (
    since: number,
    due: number | undefined = 100,
    attempt = 0
  ): Requirement => ({ kind: "section-unconfirmed", since, due, attempt })
  const proof = (over: Partial<SectionProof> = {}): SectionProof => ({
    full: true,
    ownerVersion: 4,
    headerVersion: 4,
    ...over,
  })
  const read = (over: Partial<SettleInput> = {}) =>
    settle({
      flight: "reread",
      evidence: started(10),
      epoch: 10,
      section: proof(),
      settledAt: 1000,
      ...over,
    })
  const stands = (s: TargetState) => requirementOf(s, "section-unconfirmed")

  it("знімає застосоване власне читання ТЧ: старт не раніше since, повна підмножина, ownerVersion = версії шапки", () => {
    const lifted: Record<FlightKind, boolean> = {
      load: true,
      reread: true,
      page: false,
      keys: false,
      service: false,
    }
    for (const flight of FLIGHT_KINDS)
      expect(
        stands(settleFlight(withReqs(confirm(10)), read({ flight }))) ===
          undefined,
        flight
      ).toBe(lifted[flight])
    expect(
      stands(settleFlight(withReqs(confirm(10)), read({ own: false })))
    ).toEqual(confirm(10))
  })

  it("(а) читання зі стартом раніше since не знімає і спробою не рахується", () => {
    const next = settleFlight(
      withReqs(confirm(10)),
      read({ evidence: started(9), epoch: 9 })
    )
    expect(stands(next)).toEqual(confirm(10))
  })

  it("(б) неповна підмножина не знімає: наступне читання — за відступом", () => {
    const next = settleFlight(
      withReqs(confirm(10)),
      read({ section: proof({ full: false }) })
    )
    expect(stands(next)).toEqual(confirm(10, 1500, 1))
  })

  it("(в) ownerVersion ≠ версії шапки чи шапки немає — не знімає", () => {
    for (const headerVersion of [5, undefined]) {
      const next = settleFlight(
        withReqs(confirm(10)),
        read({ section: proof({ headerVersion }) })
      )
      expect(stands(next), String(headerVersion)).toEqual(confirm(10, 1500, 1))
    }
    // Читання без звіту ТЧ доказу не несе.
    const bare = settleFlight(
      withReqs(confirm(10)),
      read({ section: undefined })
    )
    expect(stands(bare)).toEqual(confirm(10, 1500, 1))
  })

  it("(г) збій і відкинуте за епохою — повтор з відступом «мінімальної версії» від миті осідання", () => {
    for (const outcome of ["failed", "discarded-by-epoch"] as const) {
      let s = withReqs(confirm(10))
      s = settleFlight(s, read({ outcome, evidence: undefined }))
      expect(stands(s), outcome).toEqual(confirm(10, 1500, 1))
      s = settleFlight(
        s,
        read({ outcome, evidence: undefined, epoch: 12, settledAt: 2000 })
      )
      expect(stands(s), outcome).toEqual(confirm(10, 3000, 2))
    }
  })

  it("(д) бюджет вичерпано — вимога без строку: запитувач здається", () => {
    let s = withReqs(confirm(10))
    const dues: (number | undefined)[] = []
    for (let n = 0; n < 4; n++) {
      s = settleFlight(s, read({ outcome: "failed", evidence: undefined }))
      dues.push(stands(s)?.due)
    }
    expect(dues).toEqual([1500, 2000, 3000, undefined])
    expect(stands(s)).toEqual({
      kind: "section-unconfirmed",
      since: 10,
      due: undefined,
      attempt: 3,
    })
  })

  it("evicted, after-purge і closed спробою не рахуються", () => {
    for (const outcome of ["evicted", "after-purge", "closed"] as const)
      expect(
        stands(
          settleFlight(
            withReqs(confirm(10)),
            read({ outcome, evidence: undefined })
          )
        ),
        outcome
      ).toEqual(confirm(10))
  })

  it("знімається разом зі спробою; інші вимоги лишаються", () => {
    const s = withReqs(confirm(10), composition(5))
    expect(kinds(liftWithAttempt(s))).toEqual(["composition-unconfirmed"])
    const bare = withReqs(composition(5))
    expect(liftWithAttempt(bare)).toBe(bare)
  })

  it("нова постановка — нова спроба: since більший, бюджет і строк нової", () => {
    expect(
      withReqs(confirm(10, 3000, 2), confirm(12, 200)).requirements
    ).toEqual([confirm(12, 200)])
  })
})
