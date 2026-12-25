import { describe, expect, it } from "vitest"
import type { AttemptEvent } from "../attempts"
import type { ViewSpec } from "../types"
import type { SyncState, SyncTarget } from "../core"
import type { RequirementKind } from "../sync/vocabulary"
import { createFakeSource } from "../testing/fake-source"
import { readPartToWire } from "simetra/model"
import { OBJECTS, key, taskValues } from "./core-support"
import { assertEvaluated, createO2, O2_EXCEPTIONS, type O2Input } from "./o2"
import type { StampedEvent } from "./oracles"

/*
 * Самотести О2: оракул, що мовчить, коли порушення є, — не оракул. Входи
 * складено у чистій функції, без ядра й транспорту.
 */

const OBJECT = "Catalog.Task"
const fake = createFakeSource({ objects: OBJECTS })

const view = (id: number): SyncTarget => ({
  kind: "view",
  object: OBJECT,
  spec: { kind: "full", object: OBJECT },
  id,
})
const rights: SyncTarget = { kind: "service", service: "rights" }

const state = (target: SyncTarget, extra: Partial<SyncState> = {}): SyncState =>
  ({
    target,
    requirements: [],
    flights: [],
    queued: [],
    ...extra,
  }) as SyncState

// Службова ціль живе, поки живе ядро: перелік без цілей — закрите ядро, у якого
// зникають усі вимоги разом.
const alive = [state({ kind: "service", service: "version" })]

const composition = { kind: "composition-unconfirmed" } as const

const read = (id: number, journal: number, attempt?: number): StampedEvent =>
  ({
    reason: "requirement",
    requirement: "composition-unconfirmed",
    target: { kind: "view", object: OBJECT, id },
    site: "R1",
    attempt,
    request: journal + 1,
    at: 0,
    journal,
  }) as StampedEvent

const settled = (
  attempt: number,
  id: number,
  kind: "load" | "reread" | "page"
): AttemptEvent[] => [
  {
    phase: "started",
    attempt,
    kind,
    target: { kind: "view", object: OBJECT, id },
    reason: "mount",
    site: "M1",
  } as AttemptEvent,
  {
    phase: "settled",
    attempt,
    kind,
    target: { kind: "view", object: OBJECT, id },
    outcome: "applied",
  },
]

// Вигляди тестів уже застосували читання: інакше їх покриває виняток вигляду,
// що ще не завантажувся.
const loaded = [1, 2].flatMap((id) => settled(100 + id, id, "load"))

const input = (over: Partial<O2Input>): O2Input => ({
  now: 0,
  states: [],
  events: [],
  attempts: loaded,
  fake,
  storedVersion: () => undefined,
  ...over,
})

describe("O2 self-check", () => {
  it("is red for a requirement without a promise or a condition", () => {
    const o2 = createO2()
    const problem = o2.step(
      input({ states: [state(view(1), { requirements: [composition] })] })
    )
    expect(problem).toMatch(/no promise and no condition/)
  })

  it("is green for a named condition and a refusal", () => {
    const o2 = createO2()
    expect(
      o2.step(
        input({
          states: [
            state(view(1), {
              requirements: [composition],
              deferral: "tab-hidden",
            }),
            state(view(2), {
              requirements: [composition],
              refusal: "stale-object",
            }),
          ],
        })
      )
    ).toBeUndefined()
    expect(o2.evaluated()).toBe(1)
  })

  it("is red for `promised` with no flight, queue or deadline behind it", () => {
    const o2 = createO2()
    expect(
      o2.step(
        input({
          states: [
            state(view(1), {
              requirements: [composition],
              deferral: "promised",
            }),
          ],
        })
      )
    ).toMatch(/promised, but no flight/)
  })

  // Пішов до строку — читати нема для кого, доки хтось не повернеться; пішов
  // після строку — читання вже пропущено за людини.
  it("a view left before its deadline owes a read after the return, one left later is red", () => {
    const behind = [{ kind: "target-behind-header" } as const]
    const section: SyncTarget = {
      ...{ kind: "view", object: OBJECT, id: 1 },
      spec: { kind: "section", object: OBJECT, owner: "k", section: "lines" },
    }
    const run = (leftAt: number | undefined) => {
      const o2 = createO2()
      const at = (now: number, here: boolean, due?: number) =>
        o2.step(
          input({
            now,
            states: [
              state(section, {
                requirements: behind,
                ...(due === undefined ? {} : { due }),
              }),
            ],
            revalidateMs: 100,
            holderPresent: () => here,
            holderVisible: () => here,
            leftAt: () => (here ? undefined : leftAt),
          })
        )
      expect(at(0, true, 200)).toBeUndefined()
      return { at, left: at(500, false) }
    }
    // Строк, який ядро й далі показує, тримає й без підписника.
    const shown = createO2()
    const still = {
      states: [state(section, { requirements: behind, due: 200 })],
      ...{ revalidateMs: 100, holderPresent: () => false },
      ...{ holderVisible: () => false, leftAt: () => 100 },
    }
    expect(shown.step(input({ ...still, now: 0 }))).toBeUndefined()
    expect(shown.step(input({ ...still, now: 500 }))).toMatch(
      /no read by its deadline/
    )
    expect(run(200).left).toMatch(/no read by its deadline/)
    expect(run(300).left).toMatch(/no read by its deadline/)
    const { at, left } = run(100)
    expect(left).toBeUndefined()
    // Доки нікого немає, читання не винне; після повернення має межу.
    expect(at(5_000, false)).toBeUndefined()
    expect(at(6_000, true)).toBeUndefined()
    expect(at(6_101, true)).toMatch(/no promise/)
  })

  it("a pause is a debt, not an excuse: it needs a deadline and a read by it", () => {
    const paused = (due?: number) => [
      state(view(1), {
        requirements: [composition],
        deferral: "paused",
        ...(due === undefined ? {} : { due }),
      }),
    ]
    // Пауза без строку не скінчиться читанням.
    expect(createO2().step(input({ states: paused() }))).toMatch(
      /paused, but no flight/
    )
    const o2 = createO2()
    expect(o2.step(input({ now: 0, states: paused(1_000) }))).toBeUndefined()
    expect(o2.step(input({ now: 999, states: paused(1_000) }))).toBeUndefined()
    expect(o2.step(input({ now: 1_000, states: paused(1_000) }))).toMatch(
      /no read by its deadline/
    )
    // Борг, узятий до паузи, вона не знімає.
    const before = createO2()
    before.step(
      input({
        now: 0,
        states: [state(view(1), { requirements: [composition], due: 1_000 })],
      })
    )
    expect(before.step(input({ now: 1_000, states: paused(1_000) }))).toMatch(
      /no read by its deadline/
    )
    const read1 = createO2()
    read1.step(input({ now: 0, states: paused(1_000) }))
    expect(
      read1.step(
        input({
          now: 1_000,
          states: [state(view(1))],
          events: [read(1, 0)],
          attempts: [...loaded, ...settled(7, 1, "reread")],
        })
      )
    ).toBeUndefined()
  })

  it("is red for a flight with no unanswered request in a quiet state", () => {
    const o2 = createO2()
    expect(
      o2.step(
        input({
          states: [state(view(1), { flights: [{ kind: "reread" }] })],
        })
      )
    ).toMatch(/flight with no unanswered request/)
  })

  it("is red when the counter of evaluated states is zero", () => {
    const o2 = createO2()
    // Спокій без вимог нічого не оцінює.
    expect(o2.step(input({ states: [state(view(1))] }))).toBeUndefined()
    expect(o2.evaluated()).toBe(0)
    expect(() => assertEvaluated(o2.evaluated(), "self-check")).toThrow(
      /evaluated no idle state/
    )
  })

  it("keeps a deadline: a read by the due, or red", () => {
    const states = [state(view(1), { requirements: [composition], due: 1_000 })]
    const red = createO2()
    expect(red.step(input({ now: 0, states }))).toBeUndefined()
    expect(red.step(input({ now: 1_000, states }))).toMatch(
      /no read by its deadline/
    )

    const green = createO2()
    expect(green.step(input({ now: 0, states }))).toBeUndefined()
    expect(
      green.step(input({ now: 1_000, states, events: [read(1, 0)] }))
    ).toBeUndefined()
    // Читання іншої цілі строку цієї не виконує.
    const other = createO2()
    other.step(input({ now: 0, states }))
    expect(
      other.step(input({ now: 1_000, states, events: [read(2, 0)] }))
    ).toMatch(/no read by its deadline/)
  })

  it("a row's deadline is closed by the read of a view that held exactly that row at its start", () => {
    const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
    const states = [
      state(row, { requirements: [{ kind: "value-hidden" }], due: 1_000 }),
    ]
    const run = (held: string[] | undefined) => {
      const o2 = createO2()
      o2.step(input({ now: 0, states }))
      return o2.step(
        input({
          now: 1_000,
          states,
          events: [{ ...read(2, 0), ...(held === undefined ? {} : { held }) }],
        })
      )
    }
    // Вигляд, що на старті тримав саме цей рядок, читає його: борг закрито.
    expect(run([`${OBJECT}\u0000k`])).toBeUndefined()
    // Мутація: читання вигляду того самого об'єкта, що рядка не тримає, — не
    // виконання строку рядка.
    expect(run([`${OBJECT}\u0000other`])).toMatch(/no read by its deadline/)
    expect(run(undefined)).toMatch(/no read by its deadline/)
  })

  // #1294: рядок тримає ціль `include`; строк виконує лише читання, чий запит
  // цю ціль просив.
  it("a row's deadline is closed by a holder through `include` only when its request asked for the target", () => {
    const ORGS = "Catalog.Organization"
    const row: SyncTarget = { kind: "row", object: ORGS, key: "k" }
    const states = [
      state(row, { requirements: [{ kind: "value-hidden" }], due: 1_000 }),
    ]
    const run = (part: object, heldIncluded: string[]) => {
      const o2 = createO2()
      const fake = createFakeSource({ objects: OBJECTS })
      const log = [{ request: 0, query: part }] as never
      o2.step(input({ now: 0, states }))
      return o2.step(
        input({
          now: 1_000,
          states,
          fake: { ...fake, log, pending: [], inFlight: 0 },
          events: [{ ...read(2, 0), held: [], heldIncluded }],
        })
      )
    }
    const tasks = { object: { kind: "Catalog", name: "Task" } }
    const orgs = (...value: string[]) => ({
      object: { kind: "Catalog", name: "Organization" },
      where: { attribute: "ref", op: "in", value },
    })
    const held = [`${ORGS}\u0000k`]
    const missed = /no read by its deadline/
    expect(run({ ...tasks, include: ["org"] }, held)).toBeUndefined()
    expect(run(orgs("k"), held)).toBeUndefined()
    expect(run(tasks, held)).toMatch(missed)
    expect(run(orgs("other"), held)).toMatch(missed)
    expect(run({ ...tasks, include: ["org"] }, [`${ORGS}\u0000other`])).toMatch(
      missed
    )
  })

  it("a missed deadline passes only into an exception with a bound, counted from the deadline", () => {
    const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
    const withDue = state(row, {
      requirements: [{ kind: "value-hidden" }],
      due: 1_000,
    })
    const withdrawn = state(row, { requirements: [{ kind: "value-hidden" }] })
    const evaluate = (
      at: number,
      second: SyncState,
      visible: boolean,
      revalidateMs = 10_000
    ) => {
      const o2 = createO2()
      // Вигляд того самого об'єкта — тримач рядка: видимий чи ні.
      const common = {
        revalidateMs,
        holderVisible: () => visible,
        rowAlive: () => true,
      }
      o2.step(input({ now: 0, states: [withDue, state(view(3))], ...common }))
      return o2.step(
        input({ now: at, states: [second, state(view(3))], ...common })
      )
    }
    // До строку: обіцянку знято разом зі строком.
    expect(evaluate(999, withdrawn, true)).toBeUndefined()
    expect(evaluate(999, withdrawn, false)).toBeUndefined()
    // Видимий тримач — виняток з межею: у строк і після нього, поки межа не минула.
    expect(evaluate(1_000, withdrawn, true)).toBeUndefined()
    expect(evaluate(1_500, withdrawn, true)).toBeUndefined()
    // Названий стан без межі (тримача нема) пропущеного строку не прощає.
    expect(evaluate(1_000, withdrawn, false)).toMatch(/no read by its deadline/)
    expect(evaluate(1_500, withdrawn, false)).toMatch(/no read by its deadline/)
    // Межа лічиться від строку: прощений у строк, далі виняток спливає.
    const o2 = createO2()
    const bounded = {
      revalidateMs: 100,
      holderVisible: () => true,
      rowAlive: () => true,
    }
    o2.step(input({ now: 0, states: [withDue, state(view(3))], ...bounded }))
    const at = (now: number) =>
      o2.step(input({ now, states: [withdrawn, state(view(3))], ...bounded }))
    expect(at(1_000)).toBeUndefined()
    expect(at(1_150)).toBeUndefined()
    expect(at(1_500)).toMatch(/no promise and no condition/)
    // Строк лишився у `sync()`, а читання не було: червоний.
    expect(evaluate(1_000, withDue, true)).toMatch(/no read by its deadline/)
    expect(evaluate(1_000, withDue, false)).toMatch(/no read by its deadline/)
    // Вимога поза винятками й без строку, у строк чи після нього: червоний.
    const list: SyncTarget = view(1)
    const noException = createO2()
    noException.step(
      input({
        now: 0,
        states: [state(list, { requirements: [composition], due: 1_000 })],
      })
    )
    expect(
      noException.step(
        input({
          now: 1_500,
          states: [...alive, state(list, { requirements: [composition] })],
        })
      )
    ).toMatch(/no read by its deadline/)
  })

  it("a deadline missed while the tab was hidden by a `suspend` waits for the show, then the read must start within the interval", () => {
    const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
    const withDue = state(row, {
      requirements: [{ kind: "value-hidden" }],
      due: 1_000,
    })
    const withdrawn = state(row, { requirements: [{ kind: "value-hidden" }] })
    const common = { revalidateMs: 100, rowAlive: () => true }
    const start = (o2: ReturnType<typeof createO2>) =>
      o2.step(
        input({
          now: 0,
          states: [withDue],
          suspends: 0,
          tabHidden: false,
          ...common,
        })
      )
    const at = (
      o2: ReturnType<typeof createO2>,
      now: number,
      over: Partial<O2Input>
    ) =>
      o2.step(
        input({
          now,
          states: [withdrawn, state(view(3))],
          // Прихована вкладка — видимого тримача нема (названий стан рядка).
          holderVisible: () => over.tabHidden !== true,
          // `suspend` був до строку (1000), якщо тест не каже інакше.
          hiddenSince: 500,
          ...common,
          ...over,
        })
      )
    // `suspend` між записом і оцінкою, вкладка прихована: умова, без межі.
    const hidden = createO2()
    start(hidden)
    expect(at(hidden, 2_000, { suspends: 1, tabHidden: true })).toBeUndefined()
    expect(at(hidden, 50_000, { suspends: 1, tabHidden: true })).toBeUndefined()
    // Після показу читання в межах інтервалу плюс паузи — зелено...
    expect(
      at(hidden, 50_100, {
        suspends: 1,
        tabHidden: false,
        shownAt: 50_000,
        events: [{ ...read(2, 0), held: [`${OBJECT}\u0000k`] }],
      })
    ).toBeUndefined()
    // (а) ...а без читання після показу — червоний.
    const unread = createO2()
    start(unread)
    at(unread, 2_000, { suspends: 1, tabHidden: true })
    expect(
      at(unread, 50_100, { suspends: 1, tabHidden: false, shownAt: 50_000 })
    ).toBeUndefined()
    expect(
      at(unread, 50_300, { suspends: 1, tabHidden: false, shownAt: 50_000 })
    ).toMatch(/no read of the row or its holder within the interval/)
    // Строк минув на видимій вкладці, `suspend` — після строку: прихована
    // вкладка його вже не прощає (послідовність issue #413).
    const late = createO2()
    start(late)
    expect(
      at(late, 2_000, { suspends: 1, tabHidden: true, hiddenSince: 1_500 })
    ).toMatch(/no read by its deadline|no promise and no condition/)
    // (б) Без кроку `suspend` (вкладка видима, таймер нічого не зробив) —
    // пропущений строк червоний.
    const visible = createO2()
    start(visible)
    expect(at(visible, 2_000, { suspends: 0, tabHidden: false })).toMatch(
      /no read by its deadline|no promise and no condition/
    )
    // Вкладка прихована без кроку `suspend` між записом і оцінкою — теж червоний.
    const noStep = createO2()
    start(noStep)
    expect(at(noStep, 2_000, { suspends: 0, tabHidden: true })).toMatch(
      /no read by its deadline|no promise and no condition/
    )
  })

  it("a deadline passed while the key queued behind the flight becomes a queue promise bounded by that flight", () => {
    const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
    const withDue = state(row, {
      requirements: [{ kind: "value-hidden" }],
      due: 1_000,
    })
    const withdrawn = state(row, { requirements: [{ kind: "value-hidden" }] })
    const common = { revalidateMs: 100, rowAlive: () => true }
    const queuedRow = [{ at: 1_200, rows: [`${OBJECT}\u0000k`] }]
    const start = () => {
      const o2 = createO2()
      o2.step(
        input({
          now: 0,
          states: [withDue],
          suspends: 0,
          tabHidden: false,
          ...common,
        })
      )
      return o2
    }
    const at = (
      o2: ReturnType<typeof createO2>,
      now: number,
      over: Partial<O2Input>
    ) =>
      o2.step(
        input({
          now,
          states: [withdrawn, state(view(3))],
          holderVisible: () => over.tabHidden !== true,
          hiddenSince: 1_100,
          ...common,
          ...over,
        })
      )
    // Ключ стояв у черзі на мить строку, політ осів, читання ключа почалося.
    const started = start()
    expect(
      at(started, 2_000, {
        suspends: 0,
        tabHidden: false,
        waitingAt: queuedRow,
        events: [{ ...read(2, 0), held: [`${OBJECT}\u0000k`] }],
      })
    ).toBeUndefined()
    // (а) Ключа не було в черзі на мить строку: пропущений строк червоний.
    const notQueued = start()
    expect(
      at(notQueued, 2_000, {
        suspends: 0,
        tabHidden: false,
        waitingAt: [{ at: 1_200, rows: [`${OBJECT}\u0000other`] }],
      })
    ).toMatch(/no read by its deadline|no promise and no condition/)
    const noFact = start()
    expect(at(noFact, 2_000, { suspends: 0, tabHidden: false })).toMatch(
      /no read by its deadline|no promise and no condition/
    )
    // (б) Політ осів на видимій вкладці, а ключ із черги не стартував.
    const stuck = start()
    expect(
      at(stuck, 2_000, { suspends: 0, tabHidden: false, waitingAt: queuedRow })
    ).toMatch(/queued behind the flight did not start/)
    // Поставлено в чергу ПІСЛЯ строку: запис першого кроку строку без ключа.
    const late = start()
    expect(
      at(late, 2_000, {
        suspends: 1,
        tabHidden: true,
        waitingAt: [
          { at: 1_200, rows: [] },
          { at: 1_800, rows: [`${OBJECT}\u0000k`] },
        ],
      })
    ).toMatch(/no read by its deadline|no promise and no condition/)
    // `suspend` ПІСЛЯ осідання польоту (останній крок із ключем у черзі).
    const afterSettle = start()
    expect(
      at(afterSettle, 2_000, {
        suspends: 1,
        tabHidden: true,
        hiddenSince: 1_500,
        waitingAt: queuedRow,
      })
    ).toMatch(/queued behind the flight did not start/)
    // `suspend` до осідання: діє умова прихованої вкладки.
    const hidden = start()
    expect(
      at(hidden, 2_000, { suspends: 1, tabHidden: true, waitingAt: queuedRow })
    ).toBeUndefined()
  })

  it("a deadline withdrawn before its time does not stretch the exception to deadline plus bound", () => {
    const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
    const withDue = state(row, {
      requirements: [{ kind: "value-hidden" }],
      due: 1_000,
    })
    const withdrawn = state(row, { requirements: [{ kind: "value-hidden" }] })
    const common = {
      revalidateMs: 100,
      holderVisible: () => true,
      rowAlive: () => true,
    }
    const o2 = createO2()
    o2.step(input({ now: 0, states: [withDue, state(view(3))], ...common }))
    // Знято на 100, до строку: межа винятку (200) лічиться від 100, не від 1000.
    expect(
      o2.step(
        input({ now: 100, states: [withdrawn, state(view(3))], ...common })
      )
    ).toBeUndefined()
    expect(
      o2.step(
        input({ now: 900, states: [withdrawn, state(view(3))], ...common })
      )
    ).toMatch(/no promise and no condition/)
  })

  it("keeps a queue: the queued read starts, or red", () => {
    const states = [
      state(view(1), {
        requirements: [composition],
        queued: [{ kind: "reread" }],
      }),
    ]
    const red = createO2()
    red.step(input({ states }))
    expect(red.step(input({ states, now: 10 }))).toMatch(
      /queued read never started/
    )
    const green = createO2()
    green.step(input({ states }))
    expect(
      green.step(input({ states, now: 10, events: [read(1, 0)] }))
    ).toBeUndefined()
  })

  it("judges a queue behind the retry pause as a deadline, not as a queue (#496)", () => {
    // Наступник, поставлений у паузі повтору, чекає її кінця: старт до строку
    // заборонений ядром, тож борг «черга» хибний, а борг «строк» лишається.
    const states = [
      state(view(1), {
        requirements: [composition],
        queued: [{ kind: "load" }],
        due: 100,
        dueCause: "retry",
      }),
    ]
    const early = createO2()
    early.step(input({ states }))
    expect(early.step(input({ states, now: 10 }))).toBeUndefined()
    const late = createO2()
    late.step(input({ states }))
    expect(late.step(input({ states, now: 100 }))).toMatch(
      /no read by its deadline/
    )
    const read100 = createO2()
    read100.step(input({ states }))
    expect(
      read100.step(input({ states, now: 100, events: [read(1, 0)] }))
    ).toBeUndefined()
  })

  describe("a requirement disappears only with proof of its kind", () => {
    const before = [state(view(1), { requirements: [composition], due: 5 })]
    const gone = [...alive, state(view(1))]
    const after = (events: StampedEvent[], attempts: AttemptEvent[]) => {
      const o2 = createO2()
      o2.step(input({ states: before }))
      return o2.step(
        input({
          now: 5,
          states: gone,
          events,
          attempts: [...loaded, ...attempts],
        })
      )
    }

    it("is red with no read at all", () => {
      expect(after([], [])).toMatch(/disappeared with no proof/)
    })

    it("is red with a page of the same view: a page confirms only itself", () => {
      expect(after([read(1, 0, 7)], settled(7, 1, "page"))).toMatch(
        /disappeared with no proof/
      )
    })

    it("is red with a read of another view (a page drops a foreign requirement)", () => {
      expect(after([read(2, 0, 7)], settled(7, 2, "reread"))).toMatch(
        /disappeared with no proof/
      )
    })

    it("is green with an applied re-read of the view", () => {
      expect(after([read(1, 0, 7)], settled(7, 1, "reread"))).toBeUndefined()
    })

    // Хвиля, що не читає невидимий вигляд, лише ставить «склад не
    // підтверджено»: заміна не старша за те, що стояло до неї.
    const rejoin = (epoch: number | undefined, before = 5) => {
      const o2 = createO2()
      o2.step(
        input({
          states: [
            state(view(1), {
              requirements: [{ kind: "channel-rejoin", epoch: before }],
              deferral: "target-invisible",
            }),
          ],
        })
      )
      return o2.step(
        input({
          now: 5,
          states: [
            state(view(1), {
              requirements: [
                {
                  kind: "composition-unconfirmed",
                  ...(epoch === undefined ? {} : { epoch }),
                },
              ],
              deferral: "target-invisible",
            }),
          ],
        })
      )
    }

    it("is green when the rejoin of an unread view becomes its composition requirement", () => {
      expect(rejoin(6)).toBeUndefined()
    })

    it("is red when the replacing requirement has an earlier epoch or none", () => {
      expect(rejoin(3)).toMatch(/earlier epoch/)
      expect(rejoin(undefined)).toMatch(/earlier epoch/)
    })

    it("is green when the target shows a refusal: nothing is read, nothing is required", () => {
      const o2 = createO2()
      o2.step(input({ states: before }))
      expect(
        o2.step(
          input({
            now: 5,
            states: [...alive, state(view(1), { refusal: "discard-bound" })],
          })
        )
      ).toBeUndefined()
    })

    it("is green when the target goes away with the requirement", () => {
      const o2 = createO2()
      o2.step(input({ states: before }))
      expect(o2.step(input({ now: 5, states: alive }))).toBeUndefined()
    })

    it("is red for a row requirement that vanishes with no answer carrying the row", () => {
      const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
      const o2 = createO2()
      o2.step(
        input({
          states: [
            state(row, { requirements: [{ kind: "value-hidden" }], due: 5 }),
          ],
        })
      )
      const stored = input({ now: 5, states: alive, rowAlive: () => true })
      expect(o2.step(stored)).toMatch(/disappeared with no proof/)
      const gone = createO2()
      gone.step(
        input({
          states: [
            state(row, { requirements: [{ kind: "value-hidden" }], due: 5 }),
          ],
        })
      )
      expect(
        gone.step(input({ now: 5, states: alive, rowAlive: () => false }))
      ).toBeUndefined()
    })

    it("a row that left the store between two evaluations took its requirement with it", () => {
      const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
      const first = (life: number) => {
        const o2 = createO2()
        o2.step(
          input({
            states: [
              state(row, { requirements: [{ kind: "min-version" }], due: 5 }),
            ],
            rowLife: () => 0,
          })
        )
        // Рядок вилучено `purge` (крок із читанням у польоті О2 не оцінювали) і
        // прочитано знову: нова вимога його не обіцяє.
        return o2.step(
          input({
            now: 5,
            states: alive,
            rowAlive: () => true,
            rowLife: () => life,
          })
        )
      }
      expect(first(1)).toBeUndefined()
      // Без вилучення той самий рядок лишився: зникнення без доказу — червоне.
      expect(first(0)).toMatch(/disappeared with no proof/)
    })
  })

  describe("exceptions come only from the table of the gaps of main", () => {
    it("excuses the rights snapshot only while the store has no rows", () => {
      const states = [
        state(rights, { requirements: [{ kind: "rights-unconfirmed" }] }),
      ]
      expect(
        createO2().step(input({ states, storeEmpty: true }))
      ).toBeUndefined()
      expect(createO2().step(input({ states, storeEmpty: false }))).toMatch(
        /no promise and no condition/
      )
    })

    it.each([true, false])(
      "does not excuse a composition requirement of a read view, holder visible: %s",
      (visible) => {
        // Невидимого тримача називає умова `target-invisible`, а не виняток.
        const states = [state(view(1), { requirements: [composition] })]
        expect(
          createO2().step(
            input({ states, revalidateMs: 1_000, holderVisible: () => visible })
          )
        ).toMatch(/no promise/)
      }
    )

    // Видимий вигляд інших ключів того самого об'єкта рядка не читає: межа
    // тримача для такого рядка не лічиться.
    it.each<[string, ViewSpec, boolean, boolean?]>([
      ["keys of it", { kind: "keys", object: OBJECT, keys: ["k"] }, true],
      ["other keys", { kind: "keys", object: OBJECT, keys: ["x"] }, false],
      ["its card", { kind: "card", object: OBJECT, key: "k" }, true],
      ["another card", { kind: "card", object: OBJECT, key: "x" }, false],
      ["a full list that shows it", { kind: "full", object: OBJECT }, true],
      [
        "a full list without it",
        { kind: "full", object: OBJECT },
        false,
        false,
      ],
      ["a window without it", { kind: "window", object: OBJECT }, false, false],
    ])(
      "a row without a promise beside a visible view of %s",
      (_, spec, holds, shows = true) => {
        const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
        const states = [
          state({ kind: "view", object: OBJECT, spec, id: 1 }),
          state(row, { requirements: [{ kind: "version-epoch-switched" }] }),
        ]
        const seen = {
          ...{ states, holderVisible: () => true, revalidateMs: 100 },
          viewShows: () => shows,
        }
        const o2 = createO2()
        expect(o2.step(input({ ...seen, now: 0 }))).toBeUndefined()
        const late = o2.step(input({ ...seen, now: 201 }))
        if (holds) expect(late).toMatch(/no promise/)
        else expect(late).toBeUndefined()
      }
    )

    it("excuses a view that never applied a read by its holder, with a bound (row 18)", () => {
      const states = [state(view(9), { requirements: [composition] })]
      const never = {
        states,
        attempts: [] as AttemptEvent[],
        revalidateMs: 100,
      }
      // Без видимого тримача — названий стан.
      expect(
        createO2().step(input({ ...never, holderVisible: () => false }))
      ).toBeUndefined()
      // З видимим тримачем — не довше за інтервал плюс паузу збоїв.
      const o2 = createO2()
      const seen = { ...never, holderVisible: () => true }
      expect(o2.step(input({ ...seen, now: 0 }))).toBeUndefined()
      expect(o2.step(input({ ...seen, now: 200 }))).toBeUndefined()
      expect(o2.step(input({ ...seen, now: 201 }))).toMatch(/no promise/)
      // Застосоване читання знімає виняток.
      expect(
        createO2().step(
          input({
            states,
            attempts: settled(5, 9, "page"),
          })
        )
      ).toMatch(/no promise/)
    })

    it("excuses a view in the state of the first-load error without a time bound (row 18)", () => {
      const states = [state(view(9), { requirements: [composition] })]
      const failedLoad: AttemptEvent[] = [
        ...settled(5, 9, "load").slice(0, 1),
        {
          phase: "settled",
          attempt: 5,
          kind: "load",
          target: { kind: "view", object: OBJECT, id: 9 },
          outcome: "failed",
        },
      ]
      const base = {
        states,
        revalidateMs: 100,
        holderVisible: () => true,
      }
      const o2 = createO2()
      expect(
        o2.step(input({ ...base, attempts: failedLoad, now: 0 }))
      ).toBeUndefined()
      expect(
        o2.step(input({ ...base, attempts: failedLoad, now: 10_000 }))
      ).toBeUndefined()
      // Не в цьому стані (нове завантаження ще не осіло) — межа діє.
      const started = failedLoad.concat(settled(6, 9, "load").slice(0, 1))
      const other = createO2()
      other.step(input({ ...base, attempts: started, now: 0 }))
      expect(
        other.step(input({ ...base, attempts: started, now: 201 }))
      ).toMatch(/no promise/)
    })

    describe("a purged view is a named condition; a restored pair owes a read", () => {
      const states = [state(view(1), { requirements: [composition] })]
      const bare = [...alive, state(view(1))]
      const holder = { holderVisible: () => true, revalidateMs: 100 }

      it("needs no promise while purged", () => {
        expect(
          createO2().step(input({ states, purgedView: () => true }))
        ).toBeUndefined()
        expect(createO2().step(input({ states }))).toMatch(/no promise/)
      })

      it("must be read after the restore, within the bound", () => {
        const run = (events: StampedEvent[], attempts: AttemptEvent[]) => {
          const o2 = createO2()
          o2.step(input({ states, purgedView: () => true }))
          o2.step(input({ ...holder, states: bare, now: 10 }))
          return o2.step(
            input({
              ...holder,
              states: bare,
              now: 300,
              events,
              attempts: [...loaded, ...attempts],
            })
          )
        }
        expect(run([], [])).toMatch(/no read of the target within/)
        expect(run([read(1, 0, 77)], settled(77, 1, "reread"))).toBeUndefined()
      })

      it("may leave sync() instead", () => {
        const o2 = createO2()
        o2.step(input({ states, purgedView: () => true }))
        expect(o2.step(input({ states: alive, now: 10 }))).toBeUndefined()
      })
    })

    it("excuses target-behind-header by the holder of the target (row 17)", () => {
      const card: SyncTarget = {
        kind: "view",
        object: OBJECT,
        spec: { kind: "card", object: OBJECT, key: key(1) },
        id: 1,
      }
      const states = [
        state(card, { requirements: [{ kind: "target-behind-header" }] }),
      ]
      expect(
        createO2().step(
          input({ states, holderPresent: () => false, revalidateMs: 100 })
        )
      ).toBeUndefined()
      const o2 = createO2()
      const held = { states, holderPresent: () => true, revalidateMs: 100 }
      expect(o2.step(input({ ...held, now: 0 }))).toBeUndefined()
      expect(o2.step(input({ ...held, now: 101 }))).toMatch(/no promise/)
    })

    it("excuses a row requirement by the visible holders of its object (rows 2, 4, 12, 19)", () => {
      const row: SyncTarget = { kind: "row", object: OBJECT, key: "k" }
      const states = [
        state(row, { requirements: [{ kind: "value-hidden" }] }),
        state(view(1)),
      ]
      expect(
        createO2().step(
          input({ states, holderVisible: () => false, revalidateMs: 100 })
        )
      ).toBeUndefined()
      const o2 = createO2()
      const held = { states, holderVisible: () => true, revalidateMs: 100 }
      expect(o2.step(input({ ...held, now: 0 }))).toBeUndefined()
      expect(o2.step(input({ ...held, now: 201 }))).toMatch(/no promise/)
    })

    it("a row deadline promised by a holder that unsubscribed before it is void (row 19)", () => {
      const row: SyncTarget = { kind: "row", object: OBJECT, key: key(1) }
      const rowState = (due: number) =>
        state(row, { requirements: [{ kind: "value-hidden" }], due })
      const run = (stillVisible: boolean) => {
        const o2 = createO2()
        o2.step(
          input({
            now: 0,
            states: [rowState(400), state(view(1)), state(view(2))],
            holderVisible: () => true,
            revalidateMs: 100,
          })
        )
        // Строк пізніше за спливлий: інший вигляд, а перший тримач пішов.
        return o2.step(
          input({
            now: 1_000,
            states: [
              rowState(1_600),
              ...(stillVisible ? [state(view(1))] : []),
              state(view(2)),
            ],
            holderVisible: (t) =>
              t.kind === "view" && (stillVisible || t.id === 2),
            revalidateMs: 100,
          })
        )
      }
      expect(run(false)).toBeUndefined()
      expect(run(true)).toMatch(/no read by its deadline/)
    })

    it("bounds a row requirement under a card shown from the store without a read: the card has its own deadline", () => {
      const row: SyncTarget = { kind: "row", object: OBJECT, key: key(1) }
      const card: SyncTarget = {
        kind: "view",
        object: OBJECT,
        spec: { kind: "card", object: OBJECT, key: key(1) },
        id: 5,
      }
      const states = [
        state(row, { requirements: [{ kind: "value-hidden" }] }),
        state(card),
      ]
      const held = { states, holderVisible: () => true, revalidateMs: 100 }
      // Картка ще не застосувала читання, але строк має з миті показу.
      const o2 = createO2()
      expect(o2.step(input({ ...held, now: 0 }))).toBeUndefined()
      expect(o2.step(input({ ...held, now: 10_000 }))).toMatch(/no promise/)
    })

    describe("«ціль відстала від шапки» і «шапка власника» (рядки 20, 22) ідуть лише з доказом свого виду", () => {
      const section: SyncTarget = {
        kind: "view",
        object: OBJECT,
        spec: {
          kind: "section",
          object: OBJECT,
          owner: key(1),
          section: "lines",
        },
        id: 1,
      }
      const keysOf = (id: number, owner: string): SyncTarget => ({
        kind: "view",
        object: OBJECT,
        spec: { kind: "keys", object: OBJECT, keys: [owner] },
        id,
      })
      const requiring = (kind: "target-behind-header" | "owner-header") => [
        state(section, { requirements: [{ kind }] }),
      ]
      const bare = [...alive, state(section)]
      const model = { revalidateMs: 100, releaseDelayMs: 1_000 }
      const held = { holderPresent: () => true, holderVisible: () => true }
      const outcomeOf = (
        attempt: number,
        id: number,
        kind: "load" | "reread",
        outcome: "failed" | "discarded-by-epoch" | "applied"
      ): AttemptEvent[] => [
        ...settled(attempt, id, kind).slice(0, 1),
        {
          phase: "settled",
          attempt,
          kind,
          target: { kind: "view", object: OBJECT, id },
          outcome,
        } as AttemptEvent,
      ]
      /** Вимога стоїть на першому спокої й зникла на другому з даним вікном. */
      const run = (
        kind: "target-behind-header" | "owner-header",
        window: Partial<O2Input>,
        states: SyncState[] = bare
      ) => {
        const o2 = createO2()
        o2.step(input({ ...model, ...held, states: requiring(kind) }))
        return o2.step(input({ ...model, ...held, now: 10, states, ...window }))
      }
      const noProof = /disappeared with no proof/

      describe.each(["target-behind-header", "owner-header"] as const)(
        "%s",
        (kind) => {
          it.each(["failed", "discarded-by-epoch"] as const)(
            "a %s read does not lift it",
            (outcome) => {
              expect(
                run(kind, {
                  attempts: [...loaded, ...outcomeOf(8, 1, "load", outcome)],
                  events: [read(1, 0, 8)],
                })
              ).toMatch(noProof)
            }
          )

          it("the release of the holder does not lift it", () => {
            expect(run(kind, { holderPresent: () => false })).toMatch(noProof)
          })

          it("a purge of the owner does not lift it", () => {
            expect(run(kind, { ownerPurged: () => true })).toMatch(noProof)
          })

          it("an applied load or reread of the target that started in the window lifts it", () => {
            for (const read of ["load", "reread"] as const)
              expect(
                run(kind, {
                  attempts: [...loaded, ...settled(8, 1, read)],
                  events: [],
                })
              ).toBeUndefined()
          })

          it("a read that started before the requirement stood is not a proof", () => {
            // У вікні лише осідання: старт був до постановки.
            expect(
              run(kind, {
                attempts: [...loaded, ...settled(8, 1, "load").slice(1)],
              })
            ).toMatch(noProof)
          })

          it("a page of the target is not a proof", () => {
            expect(
              run(kind, { attempts: [...loaded, ...settled(8, 1, "page")] })
            ).toMatch(noProof)
          })
        }
      )

      describe("the read of another flight that covers the header key (row 20)", () => {
        const other = keysOf(2, key(1))
        const elsewhere = keysOf(3, key(2))
        const states = [...bare, state(other), state(elsewhere)]
        const answered = async (keys: string[], present: boolean) => {
          const f = createFakeSource({ objects: OBJECTS })
          if (present) f.insert(OBJECT, taskValues(1))
          const part = readPartToWire(f.index, {
            type: "query",
            query: {
              object: { kind: "Catalog", name: "Task" },
              where: { attribute: "ref", op: "in", value: keys },
              limit: 10,
            } as never,
          })
          if (!part.ok) throw new Error("wire")
          const reading = f.adapter.read([part.value])
          for (let i = 0; i < 50; i++) await Promise.resolve()
          f.deliverAll()
          await reading
          return f
        }
        const by = async (
          id: number,
          keys: string[],
          outcome: "applied" | "failed" | "discarded-by-epoch" = "applied",
          present = true
        ) => {
          const fake = await answered(keys, present)
          return {
            fake,
            attempts: [...loaded, ...outcomeOf(8, id, "reread", outcome)],
            events: [read(id, 0, 8)],
            storedVersion: () => 1,
          }
        }
        it("lifts it when the query covers the header key", async () => {
          expect(
            run("target-behind-header", await by(2, [key(1)]), states)
          ).toBeUndefined()
        })
        it("does not lift it when the query does not cover the header", async () => {
          expect(
            run("target-behind-header", await by(3, [key(2)]), states)
          ).toMatch(noProof)
        })
        it("lifts it when the query names the header, the answer lacks it and the store took the absence", async () => {
          // Шапка ТЧ — ключ 1; сервер його вже не має.
          const window = await by(2, [key(1)], "applied", false)
          expect(
            run(
              "target-behind-header",
              { ...window, storedVersion: () => "removed" },
              states
            )
          ).toBeUndefined()
          for (const stored of [1, undefined])
            expect(
              run(
                "target-behind-header",
                { ...window, storedVersion: () => stored },
                states
              )
            ).toMatch(noProof)
        })
        it("does not lift it by an absence the query did not name", async () => {
          const window = await by(2, [key(2)])
          expect(
            run(
              "target-behind-header",
              { ...window, storedVersion: () => "removed" },
              states
            )
          ).toMatch(noProof)
        })
        it("does not lift it by an absence read before the requirement stood: `removed` came from elsewhere", async () => {
          const window = await by(2, [key(1)], "applied", false)
          expect(
            run(
              "target-behind-header",
              {
                ...window,
                storedVersion: () => "removed",
                attempts: window.attempts.filter(
                  (a) => a.attempt !== 8 || a.phase === "settled"
                ),
              },
              states
            )
          ).toMatch(noProof)
        })
        it.each(["failed", "discarded-by-epoch"] as const)(
          "does not lift it by an absence of a read that is %s",
          async (outcome) => {
            const window = await by(2, [key(1)], outcome, false)
            expect(
              run(
                "target-behind-header",
                { ...window, storedVersion: () => "removed" },
                states
              )
            ).toMatch(noProof)
          }
        )
        // Старша відповідь чи рядок, якого сховище не взяло, шапки не довели.
        it.each([undefined, 2])(
          "does not lift it when the store holds the header at %s, not at the answered version",
          async (version) => {
            const window = await by(2, [key(1)])
            expect(
              run(
                "target-behind-header",
                { ...window, storedVersion: () => version },
                states
              )
            ).toMatch(noProof)
          }
        )
        it("does not lift it when the read started before the requirement stood", async () => {
          const window = await by(2, [key(1)])
          expect(
            run(
              "target-behind-header",
              {
                ...window,
                attempts: window.attempts.filter(
                  (a) => a.attempt !== 8 || a.phase === "settled"
                ),
              },
              states
            )
          ).toMatch(noProof)
        })
        it("does not lift it when the read failed", async () => {
          expect(
            run("target-behind-header", await by(2, [key(1)], "failed"), states)
          ).toMatch(noProof)
        })
        it("is not a proof of the owner header: only the load of the section is", async () => {
          expect(run("owner-header", await by(2, [key(1)]), states)).toMatch(
            noProof
          )
        })
      })

      describe("a purge of the owner keeps the requirement; the target leaves sync() within the release delay", () => {
        const purged = {
          ...model,
          ownerPurged: () => true,
          holderPresent: () => false,
        }
        const standing = requiring("target-behind-header")
        it("is red when it stays past the release delay", () => {
          const o2 = createO2()
          o2.step(input({ ...purged, states: standing }))
          o2.step(input({ ...purged, states: standing, now: 10 }))
          // Відлік — від першого спостереження без утримання.
          expect(
            o2.step(input({ ...purged, states: standing, now: 900 }))
          ).toBeUndefined()
          expect(
            o2.step(input({ ...purged, states: standing, now: 1_500 }))
          ).toBeUndefined()
          expect(
            o2.step(input({ ...purged, states: standing, now: 2_000 }))
          ).toMatch(/past the release delay/)
        })
        it("is green when it leaves", () => {
          const o2 = createO2()
          o2.step(input({ ...purged, states: standing }))
          expect(o2.step(input({ now: 900, states: alive }))).toBeUndefined()
        })
        it("is green when the owner is back: the condition is gone", () => {
          const o2 = createO2()
          o2.step(input({ ...purged, states: standing }))
          expect(
            o2.step(
              input({
                ...model,
                ...held,
                states: standing,
                now: 5_000,
                ownerPurged: () => false,
              })
            )
          ).toBeUndefined()
        })
      })
    })

    describe("the refusal exit of target-behind-header", () => {
      const section: SyncTarget = {
        kind: "view",
        object: OBJECT,
        spec: { kind: "section", object: OBJECT, owner: "o", section: "lines" },
        id: 1,
      }
      const standing = [
        state(section, { requirements: [{ kind: "target-behind-header" }] }),
      ]
      const bare = [...alive, state(section)]
      const model = { revalidateMs: 100, releaseDelayMs: 1_000 }
      const start = (o2: ReturnType<typeof createO2>) =>
        o2.step(input({ states: standing, holderPresent: () => true }))

      it("is red for any other trigger", () => {
        const o2 = createO2()
        start(o2)
        expect(
          o2.step(input({ states: bare, holderPresent: () => true, now: 10 }))
        ).toMatch(/disappeared with no proof/)
      })

      it("must be read after it leaves a refusal", () => {
        const refused = [...alive, state(section, { refusal: "discard-bound" })]
        const run = (events: StampedEvent[], attempts: AttemptEvent[]) => {
          const o2 = createO2()
          start(o2)
          expect(
            o2.step(input({ ...model, now: 10, states: refused }))
          ).toBeUndefined()
          const out = {
            ...model,
            states: bare,
            events,
            attempts: [...loaded, ...attempts],
            holderPresent: () => true,
            holderVisible: () => true,
          }
          expect(o2.step(input({ ...out, now: 20 }))).toBeUndefined()
          return o2.step(input({ ...out, now: 300 }))
        }
        expect(run([], [])).toMatch(/no read of the target within/)
        expect(run([read(1, 0, 77)], settled(77, 1, "reread"))).toBeUndefined()
      })
    })

    describe("the composition requirement of a rejoin goes only with a read after the join", () => {
      const run = (readAt: number) => {
        const o2 = createO2()
        const base = { lastJoin: () => 3 }
        o2.step(
          input({
            ...base,
            states: [
              state(view(1), {
                requirements: [{ kind: "channel-rejoin" }],
                deferral: "target-invisible",
              }),
            ],
          })
        )
        o2.step(
          input({
            ...base,
            now: 5,
            states: [
              state(view(1), {
                requirements: [{ ...composition, epoch: 9 }],
                deferral: "target-invisible",
              }),
            ],
          })
        )
        const events = [0, 1, 2, 3, 4].map((i) =>
          i === readAt ? read(1, i, 77) : read(2, i, 50 + i)
        )
        return o2.step(
          input({
            ...base,
            now: 9,
            states: alive.concat(state(view(1))),
            events,
            attempts: [...loaded, ...settled(77, 1, "reread")],
          })
        )
      }

      it("is red when the removing read started before the join", () => {
        expect(run(1)).toMatch(/started before the join/)
      })

      it("is green when it started after the join", () => {
        expect(run(4)).toBeUndefined()
      })
    })

    it("names a row of the table for every exception", () => {
      for (const exception of O2_EXCEPTIONS)
        expect(
          exception.rows.every((n) => [2, 4, 6, 12, 17, 18, 19].includes(n))
        ).toBe(true)
    })
  })

  describe("fix round: deadline, proof table, replacements", () => {
    it("F1: a deadline moved after it has passed is not forgiven", () => {
      const at = (due: number) => [
        state(view(1), { requirements: [composition], due }),
      ]
      const late = createO2()
      late.step(input({ now: 0, states: at(1_000) }))
      expect(late.step(input({ now: 1_200, states: at(5_000) }))).toMatch(
        /no read by its deadline/
      )
      const early = createO2()
      early.step(input({ now: 0, states: at(1_000) }))
      expect(early.step(input({ now: 500, states: at(5_000) }))).toBeUndefined()
    })

    it("F8: a page of the view does not keep a deadline", () => {
      const states = [state(view(1), { requirements: [composition], due: 5 })]
      const page = {
        ...read(1, 0, 7),
        target: { kind: "page", object: OBJECT, id: 1 },
      } as StampedEvent
      const o2 = createO2()
      o2.step(input({ now: 0, states }))
      expect(o2.step(input({ now: 5, states, events: [page] }))).toMatch(
        /no read by its deadline/
      )
    })

    const section: SyncTarget = {
      kind: "view",
      object: OBJECT,
      spec: {
        kind: "section",
        object: OBJECT,
        owner: key(1),
        section: "lines",
      },
      id: 1,
    }
    const hidden = (k: string): SyncTarget => ({
      kind: "row",
      object: OBJECT,
      key: k,
    })

    it("F8: a failed read does not settle the follow-up of a refusal exit", () => {
      const refused = [...alive, state(section, { refusal: "discard-bound" })]
      const standing = [
        state(section, { requirements: [{ kind: "target-behind-header" }] }),
      ]
      const bare = [...alive, state(section)]
      const run = (outcome: "failed" | "applied") => {
        const o2 = createO2()
        o2.step(input({ states: standing, revalidateMs: 100 }))
        o2.step(input({ states: refused, now: 10, revalidateMs: 100 }))
        const attempts: AttemptEvent[] = [
          ...loaded,
          {
            phase: "started",
            attempt: 40,
            kind: "reread",
            target: { kind: "view", object: OBJECT, id: 1 },
            reason: "interval",
            site: "R2",
          } as AttemptEvent,
          {
            phase: "settled",
            attempt: 40,
            kind: "reread",
            target: { kind: "view", object: OBJECT, id: 1 },
            outcome,
          },
        ]
        const out = {
          states: bare,
          attempts,
          events: [read(1, 0, 40)],
          holderVisible: () => true,
          revalidateMs: 100,
        }
        o2.step(input({ ...out, now: 20 }))
        return o2.step(input({ ...out, now: 300 }))
      }
      expect(run("failed")).toMatch(/no read of the target within/)
      expect(run("applied")).toBeUndefined()
    })

    it("F3: other requirement kinds of a purged owner need proof", () => {
      const before = [
        state(section, { requirements: [{ kind: "channel-rejoin" }] }),
      ]
      const o2 = createO2()
      o2.step(input({ states: before, holderPresent: () => true }))
      expect(
        o2.step(
          input({
            now: 5,
            states: [...alive, state(section)],
            ownerPurged: () => true,
            holderPresent: () => false,
          })
        )
      ).toMatch(/channel-rejoin disappeared with no proof/)
    })

    it("F3: a composition requirement of a view purged at the step before needs no proof, of a live one it does", () => {
      const run = (purgedBefore: boolean, kind: RequirementKind) => {
        const o2 = createO2()
        o2.step(
          input({
            states: [state(section, { requirements: [{ kind }] })],
            holderPresent: () => true,
            purgedView: () => purgedBefore,
          })
        )
        return o2.step(
          input({
            now: 5,
            states: [...alive, state(section)],
            purgedView: () => false,
          })
        )
      }
      expect(run(true, "channel-rejoin")).toBeUndefined()
      expect(run(false, "channel-rejoin")).toMatch(/disappeared with no proof/)
      // Вимога шапки `purge` не знімає: їй доказ потрібен і тут.
      expect(run(true, "target-behind-header")).toMatch(
        /disappeared with no proof/
      )
    })

    it("F5: row 17 does not cover a list view", () => {
      const list = view(3)
      const states = [
        state(list, { requirements: [{ kind: "target-behind-header" }] }),
      ]
      expect(
        createO2().step(input({ states, holderPresent: () => false }))
      ).toMatch(/no promise/)
    })

    describe("F4: «значення сховано» replaces the requirement only on the owner key", () => {
      const standing = [
        state(section, { requirements: [{ kind: "target-behind-header" }] }),
      ]
      const run = (row: SyncTarget, before: boolean) => {
        const o2 = createO2()
        const hiddenState = state(row, {
          requirements: [{ kind: "value-hidden" }],
          due: 99,
        })
        o2.step(
          input({
            states: before ? [...standing, hiddenState] : standing,
            holderPresent: () => true,
          })
        )
        return o2.step(
          input({
            now: 5,
            states: [...alive, state(section), hiddenState],
            holderPresent: () => true,
          })
        )
      }
      it("green: the owner key, new", () => {
        expect(run(hidden(key(1)), false)).toBeUndefined()
      })
      it("red: another key of the object", () => {
        expect(run(hidden(key(2)), false)).toMatch(/disappeared with no proof/)
      })
      it("red: the owner key, already hidden before", () => {
        expect(run(hidden(key(1)), true)).toMatch(/disappeared with no proof/)
      })
    })

    describe("proof table, one pair per row", () => {
      const row = hidden(key(1))
      /** Читання рядка 1 за ключем і відповідь на нього. */
      const readRow = async (f: typeof fake) => {
        const part = readPartToWire(f.index, {
          type: "query",
          query: {
            object: { kind: "Catalog", name: "Task" },
            where: { attribute: "ref", op: "in", value: [key(1)] },
            limit: 10,
          } as never,
        })
        if (!part.ok) throw new Error("wire")
        const reading = f.adapter.read([part.value])
        for (let i = 0; i < 50; i++) await Promise.resolve()
        f.deliverAll()
        await reading
      }
      const answered = async () => {
        const f = createFakeSource({ objects: OBJECTS })
        f.insert(OBJECT, taskValues(1))
        await readRow(f)
        return f
      }
      const vanish = (
        kind: "min-version" | "value-hidden" | "row-unfinished",
        f: Awaited<ReturnType<typeof answered>> | undefined,
        version?: number
      ) => {
        const o2 = createO2()
        o2.step(
          input({
            states: [
              state(row, {
                requirements: [{ kind, ...(version ? { version } : {}) }],
                due: 5,
              }),
            ],
          })
        )
        return o2.step(
          input({
            now: 5,
            states: alive,
            rowAlive: () => true,
            fake: f ?? fake,
          })
        )
      }

      it("value-hidden and row-unfinished: red with no answer, green with one", async () => {
        const f = await answered()
        for (const kind of ["value-hidden", "row-unfinished"] as const) {
          expect(vanish(kind, undefined)).toMatch(/disappeared/)
          expect(vanish(kind, f)).toBeUndefined()
        }
      })

      it("min-version: the answer must carry a version not below v", async () => {
        const f = await answered()
        expect(vanish("min-version", f, 1)).toBeUndefined()
        expect(vanish("min-version", f, 10_000_000)).toMatch(/disappeared/)
      })

      it("min-version: a lower version proves it only in an answer of another version epoch", async () => {
        const [A, B] = ["a".repeat(64), "b".repeat(64)]
        const run = async (next: string) => {
          const f = createFakeSource({ objects: OBJECTS, epoch: A })
          f.insert(OBJECT, taskValues(1))
          await readRow(f)
          const o2 = createO2()
          o2.step(
            input({
              states: [
                state(row, {
                  requirements: [{ kind: "min-version", version: 10_000_000 }],
                  due: 5,
                }),
              ],
              fake: f,
            })
          )
          f.epoch = next
          await readRow(f)
          return o2.step(
            input({ now: 5, states: alive, rowAlive: () => true, fake: f })
          )
        }
        expect(await run(A)).toMatch(/min-version disappeared with no proof/)
        expect(await run(B)).toBeUndefined()
      })

      it("min-version → version-epoch-switched is a replacement", () => {
        const o2 = createO2()
        o2.step(
          input({
            states: [
              state(row, { requirements: [{ kind: "min-version" }], due: 5 }),
            ],
          })
        )
        expect(
          o2.step(
            input({
              now: 4,
              states: [
                state(row, {
                  requirements: [{ kind: "version-epoch-switched" }],
                  due: 9,
                }),
              ],
            })
          )
        ).toBeUndefined()
      })

      it("rights- and version-unconfirmed: need an answered service part", () => {
        for (const service of ["rights", "version"] as const) {
          const target: SyncTarget = { kind: "service", service }
          const kind =
            service === "rights" ? "rights-unconfirmed" : "version-unconfirmed"
          const run = (answeredPart: boolean, rightsReplied = true) => {
            const o2 = createO2()
            o2.step(
              input({
                states: [state(target, { requirements: [{ kind }], due: 5 })],
                storeEmpty: false,
              })
            )
            const event = {
              reason: "requirement",
              requirement: kind,
              target,
              site: "S1",
              at: 0,
              journal: 0,
              request: 1,
            } as StampedEvent
            return o2.step(
              input({
                now: 5,
                states: [...alive, state(target)],
                events: answeredPart ? [event] : [],
                fake: {
                  log: [],
                  pending: [],
                  inFlight: 0,
                  index: fake.index,
                  rightsLog: [
                    {
                      request: 0,
                      known: undefined,
                      response: rightsReplied ? {} : undefined,
                    },
                  ],
                },
              })
            )
          }
          expect(run(false)).toMatch(/disappeared/)
          expect(run(true)).toBeUndefined()
          // Частина прав без відповіді підтвердженням не є.
          if (service === "rights")
            expect(run(true, false)).toMatch(/disappeared/)
        }
      })

      it("channel-rejoin and hydration-trust: an applied read of the view", () => {
        for (const kind of ["channel-rejoin", "hydration-trust"] as const) {
          const run = (attempts: AttemptEvent[]) => {
            const o2 = createO2()
            o2.step(
              input({
                states: [state(view(1), { requirements: [{ kind }], due: 5 })],
              })
            )
            return o2.step(
              input({
                now: 5,
                states: [...alive, state(view(1))],
                attempts: [...loaded, ...attempts],
                events: [read(1, 0, 7)],
              })
            )
          }
          expect(run([])).toMatch(/disappeared/)
          expect(run(settled(7, 1, "reread"))).toBeUndefined()
        }
      })

      it("hydration-trust → value-hidden of an owner key is a replacement", () => {
        const keysView: SyncTarget = {
          kind: "view",
          object: OBJECT,
          spec: { kind: "keys", object: OBJECT, keys: [key(1)] },
          id: 4,
        }
        const o2 = createO2()
        o2.step(
          input({
            states: [
              state(keysView, {
                requirements: [{ kind: "hydration-trust" }],
                due: 5,
              }),
            ],
          })
        )
        expect(
          o2.step(
            input({
              now: 5,
              states: [
                ...alive,
                state(keysView),
                state(row, {
                  requirements: [{ kind: "value-hidden" }],
                  due: 9,
                }),
              ],
            })
          )
        ).toBeUndefined()
      })

      it("a session beyond the discard limit drops row requirements with its views", () => {
        const refused = [...alive, state(view(1), { refusal: "discard-bound" })]
        const run = (states: SyncState[]) => {
          const o2 = createO2()
          o2.step(
            input({
              states: [
                state(row, { requirements: [{ kind: "min-version" }], due: 5 }),
              ],
            })
          )
          return o2.step(input({ now: 5, states, rowAlive: () => true }))
        }
        expect(run(refused)).toBeUndefined()
        expect(run(alive)).toMatch(/disappeared/)
      })

      it("a closed core drops all requirements with no proof", () => {
        const o2 = createO2()
        o2.step(
          input({
            states: [state(view(1), { requirements: [composition], due: 5 })],
          })
        )
        expect(
          o2.step(
            input({
              now: 5,
              states: [state(view(1), { refusal: "closed" })],
            })
          )
        ).toBeUndefined()
        const live = createO2()
        live.step(
          input({
            states: [state(view(1), { requirements: [composition], due: 5 })],
          })
        )
        expect(
          live.step(input({ now: 5, states: [...alive, state(view(1))] }))
        ).toMatch(/disappeared/)
      })
    })
  })
})
