import { frozenValues } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals, type SectionOutcome } from "../core"
import type { FakeRead } from "../testing/fake-source"
import type { ViewSpec } from "../types"
import {
  TASK,
  key,
  seed,
  settle,
  setup,
  watch,
  type CoreHarness,
} from "./core-support"

/*
 * Вимога «ТЧ підтверджено перед записом» над справжнім ядром і фейковим
 * сервером (спека ядра синхронізації §5.2): читання
 * одразу, повтор за відступом «мінімальної версії», після бюджету — `gave-up`;
 * доводить лише читання зі стартом не раніше постановки, чиї рядки й шапка
 * однієї версії. Таймер — планувальник ядра, тож час фейковий.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const SECTION: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: key(1),
  section: "lines",
}
const CARD: ViewSpec = { kind: "card", object: TASK, key: key(1) }
const EPOCH = "e".repeat(64)

/**
 * Ядро з утриманим і прочитаним виглядом ТЧ задачі 1 (і, за потреби, її
 * карткою); читання тримає тест. `preload` — ТЧ тримає лише `preload`, без
 * підписника. `confirm` — поставити вимогу одразу: її перше читання стартує в
 * тій самій мікрозадачі планувальника.
 */
async function held(
  options: { card?: boolean; confirm?: boolean; preload?: boolean } = {}
) {
  const h = setup({
    mode: "manual",
    now: () => Date.now(),
    limits: { releaseDelayMs: 100 },
    // Рядок підтверджено лише за відомої епохи версій (`client-write.md` «Дельта ТЧ»): сесія без неї
    // нічого не підтверджує, тож гарнітура несе епоху бази платформи.
    epoch: EPOCH,
  })
  seed(h.fake, 1, 1)
  h.fake.setLines(TASK, key(1), "lines", [
    { ref: key(901), qty: 1, lineNumber: 1 },
  ])
  const watcher =
    options.preload === true
      ? (void h.core.preload(SECTION, { ttlMs: 60_000 }), undefined)
      : watch(h.core.view(SECTION))
  if (options.card === true) watch(h.core.view(CARD))
  await settle()
  h.fake.deliverAll()
  await settle()
  const outcomes: SectionOutcome[] = []
  const internals = coreInternals(h.core)
  const confirm = () =>
    internals.confirmSection(internals.registry.find(SECTION)!, (o) =>
      outcomes.push(o)
    )
  const lift = options.confirm === false ? () => undefined : confirm()
  return { ...h, watcher, outcomes, lift, confirm }
}

const requirement = (h: CoreHarness) =>
  h.inspect
    .sync()
    .find((t) => t.target.kind === "view" && t.target.spec.kind === "section")
    ?.requirements.find((r) => r.kind === "section-unconfirmed")

const sectionState = (h: CoreHarness) =>
  h.inspect
    .sync()
    .find((t) => t.target.kind === "view" && t.target.spec.kind === "section")

const isSection = (r: FakeRead) =>
  r.query !== undefined && "tabularSection" in r.query

const sectionReads = (h: CoreHarness) => h.fake.pending.filter(isSection).length

/** Забирає всі частини запиту читання ТЧ (рядки й шапка однієї пачки). */
const takeSectionRequest = (h: CoreHarness): FakeRead[] => {
  const request = h.fake.pending.find(isSection)!.log.request
  const parts: FakeRead[] = []
  while (h.fake.pending.some((r) => r.log.request === request))
    parts.push(h.fake.take((r) => r.log.request === request))
  return parts
}

describe("section-unconfirmed: the requirement of a line delta", () => {
  it("is read at once by a system re-read and confirmed by its full answer", async () => {
    const h = await held()
    expect(requirement(h)).toEqual({
      kind: "section-unconfirmed",
      epoch: expect.any(Number),
      attempt: 0,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(sectionReads(h)).toBe(1)
    expect(h.reads.events.at(-1)).toMatchObject({
      reason: "requirement",
      requirement: "section-unconfirmed",
      site: "R19",
    })
    h.fake.deliverAll()
    await settle()
    expect(h.outcomes).toEqual(["confirmed"])
    expect(requirement(h)).toBeUndefined()
  })

  it("a read that started before the requirement does not confirm it: its own read follows", async () => {
    const h = await held({ confirm: false })
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(sectionReads(h)).toBe(1)
    h.confirm()
    await vi.advanceTimersByTimeAsync(0)
    h.fake.deliverAll()
    await settle()
    expect(h.outcomes).toEqual([])
    expect(requirement(h)).toMatchObject({ attempt: 0 })
    expect(sectionReads(h)).toBe(1)
    h.fake.deliverAll()
    await settle()
    expect(h.outcomes).toEqual(["confirmed"])
  })

  it("an answer older than the header in the store does not confirm it: the load of the section behind the header does", async () => {
    const h = await held({ card: true })
    await vi.advanceTimersByTimeAsync(0)
    const stale = takeSectionRequest(h)
    // Шапка в сховищі стає новішою за версію, на якій відповість читання ТЧ;
    // перечитування ТЧ стає хвостом за читанням вимоги.
    h.fake.edit(TASK, key(1), { title: "moved" })
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    h.fake.deliverAll()
    await settle()
    for (const part of stale) part.answer(part.issuedAt)
    await settle()
    // Шапка новіша за читання вимоги: ТЧ відстала від шапки й завантажується
    // (M4), а перечитування, яке воно випередило, осідає `evicted` — ні
    // доказом, ні спробою бюджету.
    expect(h.outcomes).toEqual([])
    expect(requirement(h)).toMatchObject({ attempt: 0 })
    expect(h.reads.attempts.at(-1)).toMatchObject({
      phase: "settled",
      kind: "reread",
      outcome: "evicted",
    })
    h.fake.deliverAll()
    await settle()
    expect(h.outcomes).toEqual(["confirmed"])
  })

  it("lines read below the header the store confirms do not confirm it, also on a section held only by preload", async () => {
    const h = await held({ preload: true, card: true })
    await vi.advanceTimersByTimeAsync(0)
    const stale = takeSectionRequest(h)
    // Новішу шапку приносить читання картки, а не ТЧ: ТЧ без підписника
    // перевірка шапки не дочитує, тож відповідь вимоги осідає застосованою.
    h.fake.edit(TASK, key(1), { title: "moved" })
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(sectionReads(h)).toBe(0)
    h.fake.deliverAll()
    await settle()
    for (const part of stale) part.answer(part.issuedAt)
    await settle()
    expect(h.reads.attempts.at(-1)).toMatchObject({
      phase: "settled",
      kind: "reread",
      outcome: "applied",
    })
    expect(h.outcomes).toEqual([])
    expect(requirement(h)).toMatchObject({ attempt: 1 })
    await vi.advanceTimersByTimeAsync(500)
    h.fake.deliverAll()
    await settle()
    expect(h.outcomes).toEqual(["confirmed"])
  })

  it("a hide of the owner while its read flies does not confirm it", async () => {
    const h = await held({ preload: true })
    await vi.advanceTimersByTimeAsync(0)
    const flying = takeSectionRequest(h)
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    for (const part of flying) part.answer()
    await settle()
    expect(h.outcomes).toEqual([])
    expect(requirement(h)).toMatchObject({ attempt: 1 })
  })

  it("a failed read is retried by the budget of min-version; past the budget the requester gives up", async () => {
    const h = await held()
    const pauses = [500, 1000, 2000]
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) {
        await vi.advanceTimersByTimeAsync(pauses[attempt - 1]! - 1)
        expect(sectionReads(h), `before ${attempt}`).toBe(0)
      }
      await vi.advanceTimersByTimeAsync(attempt === 0 ? 0 : 1)
      expect(sectionReads(h), `at ${attempt}`).toBe(1)
      for (const part of takeSectionRequest(h)) part.fail("command.internal")
      await settle()
      if (attempt < 3) {
        expect(requirement(h), `after ${attempt}`).toMatchObject({
          attempt: attempt + 1,
        })
        // Строк повтору — від миті осідання.
        expect(sectionState(h)?.due, `due after ${attempt}`).toBe(
          Date.now() + pauses[attempt]!
        )
      }
    }
    expect(h.outcomes).toEqual(["gave-up"])
    expect(requirement(h)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sectionReads(h)).toBe(0)
  })

  it("repeated evictions still end: each evicting load proves or counts a try, so the budget runs out", async () => {
    const h = await held({ card: true })
    const evictions = () =>
      h.reads.attempts.filter(
        (a) =>
          a.phase === "settled" && "outcome" in a && a.outcome === "evicted"
      ).length
    for (let i = 0; i < 12 && h.outcomes.length === 0; i++) {
      await vi.advanceTimersByTimeAsync(0)
      const flying = takeSectionRequest(h)
      const v = h.fake.edit(TASK, key(1), { title: `moved ${i}` })
      // Чергуються: новішу шапку приносить читання картки — ТЧ відстала, і її
      // завантаження витісняє читання, що летить (`evicted`, не спроба); і
      // сигнал новішої версії — завантаження, що летить, осідає без доказу
      // (спроба бюджету).
      if (i % 2 === 0) void h.core.revalidate(TASK, { visibleOnly: false })
      else h.core.commit((w) => w.markStale(TASK, [key(1)], v), h.core.token())
      await settle()
      for (const read of h.fake.pending.filter(
        (r) =>
          !h.fake.pending.some(
            (q) => q.log.request === r.log.request && isSection(q)
          )
      ))
        h.fake.take((r) => r === read).answer()
      await settle()
      // Відповідь, що летіла, — на мить свого запиту (репліка відстала).
      for (const part of flying) part.answer(part.issuedAt)
      await settle()
      await vi.advanceTimersByTimeAsync(2_000)
    }
    expect(evictions()).toBe(4)
    expect(h.outcomes).toEqual(["gave-up"])
    expect(requirement(h)).toBeUndefined()
  })

  it("a header at the lines' version with a newer known version (minVersion) does not confirm it", async () => {
    const h = await held({ preload: true })
    await vi.advanceTimersByTimeAsync(0)
    const flying = takeSectionRequest(h)
    // Сигнал версії V2, потім відповідь репліки на мить V1: рядки й шапка
    // однієї версії, але шапку відомо як стару.
    const v = h.fake.edit(TASK, key(1), { title: "moved" })
    h.core.commit((w) => w.markStale(TASK, [key(1)], v), h.core.token())
    for (const part of flying) part.answer(part.issuedAt)
    await settle()
    expect(h.outcomes).toEqual([])
    expect(requirement(h)).toMatchObject({ attempt: 1 })
    await vi.advanceTimersByTimeAsync(500)
    h.fake.deliverAll()
    await settle()
    expect(h.outcomes).toEqual(["confirmed"])
  })

  it("an answer the store rejects does not confirm it, although the store holds a confirmed section of a newer version", async () => {
    const h = await held({ preload: true })
    await vi.advanceTimersByTimeAsync(0)
    const flying = takeSectionRequest(h)
    // Новіші шапку й повні рядки її версії записано повз це читання;
    // відповідь репліки на мить старту — старша, і сховище її відкидає: доказ
    // — лише те, що записало саме читання вимоги, а не стан сховища.
    const v = h.fake.setLines(TASK, key(1), "lines", [
      { ref: key(902), qty: 2, lineNumber: 1 },
    ])
    const internals = coreInternals(h.core)
    const o = internals.objects.get(TASK)!
    h.core.commit(
      (w) =>
        w.apply(
          TASK,
          {
            rows: [{ ...h.fake.row(TASK, key(1))!, versionEpoch: EPOCH }],
            absent: [],
          },
          internals.epochs.next(),
          EPOCH
        ),
      h.core.token()
    )
    o.sections.put(
      { assert: () => {} },
      key(1),
      "lines",
      [
        {
          key: key(902),
          values: frozenValues({ ref: key(902), qty: 2, lineNumber: 1 }),
        },
      ],
      v,
      EPOCH,
      h.core.readEpoch(),
      o.sections.get(key(1), "lines")!.scope,
      "owner-section"
    )
    for (const part of flying) part.answer(part.issuedAt)
    await settle()
    expect(o.sections.get(key(1), "lines")?.ownerVersion).toBe(v)
    expect(h.outcomes).toEqual([])
    expect(requirement(h)).toMatchObject({ attempt: 1 })
  })

  it("an owner that became removed gives up at once: its section can no longer be proved", async () => {
    const h = await held({ card: true })
    await vi.advanceTimersByTimeAsync(0)
    const flying = takeSectionRequest(h)
    h.fake.remove(TASK, key(1))
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    h.fake.deliverAll()
    await settle()
    expect(h.outcomes).toEqual(["gave-up"])
    expect(requirement(h)).toBeUndefined()
    for (const part of flying) part.answer()
    await settle()
  })

  it("a first load that fails under the requirement's tail leaves no due-now timer without a read: the re-read follows at once", async () => {
    const h = setup({
      mode: "manual",
      now: () => Date.now(),
      limits: { releaseDelayMs: 100 },
      epoch: EPOCH,
    })
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", [
      { ref: key(901), qty: 1, lineNumber: 1 },
    ])
    const w = watch(h.core.view(SECTION))
    await settle()
    const load = takeSectionRequest(h)
    const outcomes: SectionOutcome[] = []
    const internals = coreInternals(h.core)
    internals.confirmSection(internals.registry.find(SECTION)!, (o) =>
      outcomes.push(o)
    )
    // Завантаження стартувало раніше за вимогу: її обіцяє хвіст R19 за ним.
    await vi.advanceTimersByTimeAsync(0)
    expect(sectionReads(h)).toBe(0)
    for (const part of load) part.fail("command.unavailable")
    await settle()
    // Хвіст неприйнятого вигляду не читає, а строк вимоги — «зараз»:
    // планувальник читає її одразу, а не чекає паузи збоїв завантаження, і
    // поки читання летить, строку «зараз» не лишається.
    await vi.advanceTimersByTimeAsync(0)
    expect(sectionReads(h)).toBe(1)
    expect(h.inspect.schedulerDueAt() ?? Infinity).toBeGreaterThan(Date.now())
    expect(h.reads.events.at(-1)).toMatchObject({
      reason: "requirement",
      requirement: "section-unconfirmed",
      site: "R19",
    })
    h.fake.deliverAll()
    await settle()
    expect(outcomes).toEqual(["confirmed"])
    expect(requirement(h)).toBeUndefined()
    // Читання вимоги вигляду не завантажує: збійне перше завантаження
    // замінює завантаження цілі, що відстала від шапки (M4), і вигляд готовий.
    h.fake.deliverAll()
    await settle()
    expect(w.seen.at(-1)?.status).toBe("ready")
  })

  it("a released section view gives up", async () => {
    const h = await held()
    h.watcher!.unsubscribe()
    await vi.advanceTimersByTimeAsync(100)
    expect(h.outcomes).toEqual(["gave-up"])
  })

  it("a closed session gives no outcome: the journal closes the attempt", async () => {
    const h = await held()
    h.core.close("disposed")
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.outcomes).toEqual([])
  })

  it("is lifted with the attempt: no outcome and no retry", async () => {
    const h = await held()
    await vi.advanceTimersByTimeAsync(0)
    h.lift()
    expect(requirement(h)).toBeUndefined()
    for (const part of takeSectionRequest(h)) part.fail("command.internal")
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sectionReads(h)).toBe(0)
    h.lift()
    expect(h.outcomes).toEqual([])
  })
})
