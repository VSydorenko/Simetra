import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { interruptWithin, modelRun, settleRuns } from "./core-support"
import { assertEvaluated } from "./o2"
import { assertEvaluated as assertO3Evaluated } from "./o3"
import { placementCounters, resetPlacementCounters } from "./placement-oracle"
import {
  resetWriteCounters,
  unseenJournalStates,
  writeCounters,
} from "./journal-model"
import {
  assertCoreJournalJudged,
  resetCoreJournalJudgements,
} from "./core-model-judged"
import { silentRereads } from "./journal-facts"
import {
  REVALIDATE_MS,
  STATUS_FULL,
  ORG_FULL,
  WIDE_WINDOW,
  SIZED_WINDOW,
  sized,
  STEP,
  WIDE_STEP,
  type Profile,
  type Step,
} from "./core-model-steps"
import {
  runState,
  wideDemands,
  runModel,
  RUNS,
  WRITE_RUNS,
  PLAIN_ORACLE_SEED,
  property,
  wideProperty,
  writeProperty,
  BUDGET_MS,
  RIGHTS_BUDGET_MS,
  assertPlacementJudged,
  judgedRun,
} from "./core-model"
import {
  budgetFor,
  fixedRun,
  innerSeed,
  propertyRun,
  searching,
} from "../../../../test/property-run"

/*
 * Модельний тест ядра — гейт блоку (`docs/architecture/client-data.md` «Інваріанти», «Діагностика й
 * оракули»). Випадкові переплетення над фейковим сервером з історією: утримання
 * виглядів, відповіді на будь-який запит у польоті в будь-якому порядку
 * (зокрема пізні — після звільнення, `purge` чи `close`), чужі правки,
 * видалення й переїзди між скоупами, зміна видимості (RLS), `purge`,
 * `revalidate`, позначки, плин часу й `close`. Після кожного кроку модель
 * перевіряє інваріанти ядра; самотест вмикає навмисні дефекти
 * (`inspectCore().defects`) і чекає червоного.
 *
 * Еталон — не друга реалізація ядра, а сервер з історією і журнал
 * доставлених відповідей: кожне показане значення мусить прийти з
 * відповіді, яку модель доставила, і дорівнювати стану сервера на мить того
 * читання; значення після `removed` чи `purge` — лише з читання, яке
 * почалось після позначки.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
// Прогін, перерваний межею часу, закриває ядро й таймери ще в своєму тесті.
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

const WRITE_JITTER_SEED = 35
/** Properties of this file: they share the time limit of the search. */
const PROPERTIES = 10
/**
 * A run without O1–O4. The search takes it too: a finding stops its judged twin
 * early, and then only this one reaches the rest of the sequences.
 */
const unjudgedRun = (profile: string, runs: number) =>
  propertyRun(`core-model/${profile} without O1–O4`, {
    seed: PLAIN_ORACLE_SEED,
    runs,
  })

/** An own write of a wide run settles, then the hidden tab rests. */
const IDLE_WIDE: Step[] = [
  { t: "sub", v: WIDE_WINDOW },
  ...Array.from({ length: 6 }, (): Step => ({
    t: "answer",
    pick: 0,
    how: "ok",
    at: 0,
  })),
  { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
  { t: "run", pick: 0, how: "ok", at: 0 },
  { t: "suspend" },
  ...Array.from({ length: 8 }, (): Step => ({ t: "time", ms: 60_000 })),
]

/**
 * Покриття судить лише закріплений прогін (#1188): випадковий сид міг би не
 * досягти стану без жодного дефекту, і червоне без шляху до причини.
 * Без тактів із читанням інваріанти планувальника порожні.
 */
const assertTicksRead = (profile: string) =>
  expect(
    runState.tickReads,
    `no tick with a read (${profile})`
  ).toBeGreaterThan(0)

describe("core model", () => {
  it(
    "holds the invariants over random interleavings",
    async () => {
      const run = unjudgedRun("plain", RUNS)
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(
          property([], true, false, false, REVALIDATE_MS, false),
          {
            ...run,
            ...interruptWithin(budgetFor(BUDGET_MS, RUNS, PROPERTIES)),
          }
        )
      } finally {
        runState.pinnedRandom = true
      }
    },
    budgetFor(BUDGET_MS, RUNS, PROPERTIES)
  )

  it(
    "judges O1–O4 over the pinned seed (plain)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.tickReads = 0
      runState.idleChecks = 0
      resetPlacementCounters()
      const run = judgedRun("plain")
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(property(), {
          ...run,
          ...interruptWithin(budgetFor(BUDGET_MS, RUNS, PROPERTIES)),
        })
      } finally {
        runState.pinnedRandom = true
      }
      if (searching) return
      assertEvaluated(runState.o2Checks, "the plain property")
      assertO3Evaluated(runState.o3Checks, "the plain property")
      assertPlacementJudged("plain", ["full-load", "window-page", "hydration"])
      assertTicksRead("plain")
      expect(
        runState.idleChecks,
        "no step in an idle window (plain)"
      ).toBeGreaterThan(0)
    },
    budgetFor(BUDGET_MS, RUNS, PROPERTIES)
  )

  // Каталог зі знімком прав: ті самі кроки й кроки знімка — втрата
  // пари, звуження, без змін, збій, утримана відповідь, читання до знімка,
  // інший користувач. Без прав прогін вище лишається тим самим (насіння
  // самотесту й регресій не зсуваються).
  it(
    "holds the invariants with the rights snapshot",
    async () => {
      const run = unjudgedRun("rights", RUNS)
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(property([], true, true, false, REVALIDATE_MS, false), {
          ...run,
          ...interruptWithin(budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)),
        })
      } finally {
        runState.pinnedRandom = true
      }
    },
    budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)
  )

  it(
    "judges O1–O4 over the pinned seed (rights snapshot)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.tickReads = 0
      runState.idleChecks = 0
      resetPlacementCounters()
      const run = judgedRun("rights")
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(property([], true, true), {
          ...run,
          ...interruptWithin(budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)),
        })
      } finally {
        runState.pinnedRandom = true
      }
      if (searching) return
      assertEvaluated(runState.o2Checks, "the rights property")
      assertO3Evaluated(runState.o3Checks, "the rights property")
      assertPlacementJudged("rights", ["full-load", "window-page", "hydration"])
      assertTicksRead("rights")
      expect(
        runState.idleChecks,
        "no step in an idle window (rights)"
      ).toBeGreaterThan(0)
    },
    budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)
  )

  // Приймач сигналів: ті самі кроки й кроки знімка прав плюс сигнали
  // каналу змін у будь-якому порядку з дублями, приєднання з `recovered` і
  // без, розриви, відмови каналу й з'єднання. Прогони без сигналів не
  // змінюються (їхні насіння самотесту й регресій не зсуваються).
  it(
    "holds the invariants with the signal receiver",
    async () => {
      const run = unjudgedRun("signals", RUNS)
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(property([], true, true, true, REVALIDATE_MS, false), {
          ...run,
          ...interruptWithin(budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)),
        })
      } finally {
        runState.pinnedRandom = true
      }
    },
    budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)
  )

  it(
    "judges O1–O4 over the pinned seed (signal receiver)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.tickReads = 0
      runState.idleChecks = 0
      resetPlacementCounters()
      const run = judgedRun("signals")
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(property([], true, true, true), {
          ...run,
          ...interruptWithin(budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)),
        })
      } finally {
        runState.pinnedRandom = true
      }
      if (searching) return
      assertEvaluated(runState.o2Checks, "the signals property")
      assertO3Evaluated(runState.o3Checks, "the signals property")
      assertPlacementJudged("signals", [
        "full-load",
        "window-page",
        "hydration",
      ])
      assertTicksRead("signals")
      expect(
        runState.idleChecks,
        "no step in an idle window (signals)"
      ).toBeGreaterThan(0)
    },
    budgetFor(RIGHTS_BUDGET_MS, RUNS, PROPERTIES)
  )

  // Профіль запису: запис із чергою ключа поверх
  // кроків сигналів і прав; Ж1–Ж2 судить модуль моделі запису. Старі
  // прогони не змінюються (їхні сиди не зсуваються).
  it(
    "holds the write invariants over random interleavings",
    async () => {
      const run = unjudgedRun("write", WRITE_RUNS)
      runState.pinnedRandom = innerSeed(run, WRITE_JITTER_SEED)
      try {
        await fc.assert(writeProperty(false), {
          ...run,
          ...interruptWithin(
            budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
          ),
        })
      } finally {
        runState.pinnedRandom = true
      }
    },
    budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
  )

  it(
    "judges O1–O4 and the write oracles over the pinned seed (write)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.tickReads = 0
      runState.idleChecks = 0
      resetWriteCounters()
      resetPlacementCounters()
      resetCoreJournalJudgements()
      const run = judgedRun("write")
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(writeProperty(true), {
          ...run,
          ...interruptWithin(
            budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
          ),
        })
      } finally {
        runState.pinnedRandom = true
      }
      if (searching) return
      assertEvaluated(runState.o2Checks, "the write property")
      assertO3Evaluated(runState.o3Checks, "the write property")
      assertPlacementJudged("write", ["full-load", "window-page", "own-create"])
      assertTicksRead("write")
      expect(
        runState.idleChecks,
        "no step in an idle window (write)"
      ).toBeGreaterThan(0)
      // Ж1–Ж2 судили свої стани: відкинуте поле й повтор версійного шляху.
      expect(
        writeCounters.discarded,
        "no field equal to its base discarded (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.secondRuns,
        "no second run of the version path (pinned)"
      ).toBeGreaterThan(0)
      // Ключ від викликача: створення ще раз після відмови. Відмову над
      // неосілою спробою доводять записані кроки (`model-regressions.test.ts`).
      expect(
        writeCounters.createdAgain,
        "no create again with the key of a refused one (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.fieldsRefusals,
        "no conflict fields from the fake's CAS (pinned)"
      ).toBeGreaterThan(0)
      // Межа часу запису: сервер виконав запис пізніше за неї або відмовив йому.
      expect(
        writeCounters.lateCommitted,
        "no write committed past its deadline (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.lateRefused,
        "no write refused past its deadline (pinned)"
      ).toBeGreaterThan(0)
      // Версія черги (`client-write.md` «Черга ключа запису й доказ бази»): зрушена
      // власним записом, двома й більше, і лишена — за причиною. Базу з
      // показаного поля цей раннер не бере: «базу передано» судить модель журналу.
      const { versionMoved, versionChained, versionKept } = writeCounters
      expect(
        versionMoved,
        "no run at a version an own write moved (pinned)"
      ).toBeGreaterThan(0)
      expect(
        versionChained,
        "no run at a version two own writes moved (pinned)"
      ).toBeGreaterThan(0)
      expect(
        versionKept.foreign,
        "no run at the caller's version over a foreign change (pinned)"
      ).toBeGreaterThan(0)
      expect(
        versionKept.refused,
        "no run at the caller's version behind a refusal (pinned)"
      ).toBeGreaterThan(0)
      expect(
        versionKept.epoch,
        "no run at the caller's version over an epoch switch (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.leftOnSettle,
        "no refusal judged out of the journal at its settle (pinned)"
      ).toBeGreaterThan(0)
      // Ж3 бачив кожен стан виклику, Ж4 — межу журналу, а нове правило
      // судило локальну відмову над підтвердженим рядком.
      expect(unseenJournalStates(), "Ж3 states never seen (pinned)").toEqual([])
      expect(
        writeCounters.journalFull,
        "no data.journal-full (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.localJudged,
        "no local refusal judged against a confirmed row (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.freeReplace,
        "no refusal replaced on a key the model knows free (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.busyReplace,
        "no refusal replaced on a key the model knows busy (pinned)"
      ).toBeGreaterThan(0)
      // Ж4 про перечитування підтвердження судив вимогливо в кожного читача.
      expect(
        silentRereads(writeCounters.rereads),
        "Ж4 readers with no demanding judgement of a re-read (pinned)"
      ).toEqual([])
      expect(
        writeCounters.removedErasures,
        "no queue erased by a repeated «no row» judged (pinned)"
      ).toBeGreaterThan(0)
      // Кожна дія запису осіла `ok`; рядок власного `create` судився в
      // складі вигляду; помилка викликача кинула синхронно (`client-write.md`, «Мутація»).
      for (const [action, count] of Object.entries(writeCounters.settledOk))
        expect(count, `${action} never settled ok (pinned)`).toBeGreaterThan(0)
      expect(
        writeCounters.placed,
        "no own create judged first among other rows (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.typeErrors,
        "no caller error thrown (pinned)"
      ).toBeGreaterThan(0)
      // Судді журналу: кожен увімкнений дав вимогливе судження.
      assertCoreJournalJudged()
    },
    budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
  )

  // Профіль ширини оракула розміщення (спека #792 §5.1): нові
  // вигляди хвоста `SPECS` судяться, а невідоме місце,
  // `full` понад межу й вигляд організацій дають вимогливі судження.
  it(
    "judges the placement oracle over the wide views (pinned seed)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      resetWriteCounters()
      resetPlacementCounters()
      wideDemands.order = {}
      wideDemands.any = {}
      wideDemands.org = 0
      const run = judgedRun("wide")
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(wideProperty(), {
          ...run,
          ...interruptWithin(
            budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
          ),
        })
      } finally {
        runState.pinnedRandom = true
      }
      if (searching) return
      assertEvaluated(runState.o2Checks, "the wide property")
      assertO3Evaluated(runState.o3Checks, "the wide property")
      assertPlacementJudged("wide", [
        "full-load",
        "window-page",
        "full-over",
        "own-create",
        "hydration",
      ])
      // Нові вигляди судились: порядок у `full` задач за
      // `rank` і в `full` організацій за `name`, вимогливе судження у
      // вікні з фільтром, невідоме місце, розміщення `full`
      // понад межу й вигляд організацій.
      expect(
        wideDemands.order[STATUS_FULL] ?? 0,
        "no demanding placement judgement of the order in the full view of tasks by rank (wide)"
      ).toBeGreaterThan(0)
      expect(
        wideDemands.order[ORG_FULL] ?? 0,
        "no demanding placement judgement of the order in the full view of organizations by name (wide)"
      ).toBeGreaterThan(0)
      expect(
        wideDemands.any[WIDE_WINDOW] ?? 0,
        "no demanding placement judgement in the filtered window (wide)"
      ).toBeGreaterThan(0)
      expect(
        placementCounters.sources["full-over"],
        "no placement by full over the limit (wide)"
      ).toBeGreaterThan(0)
      expect(
        placementCounters.demanded.unknown,
        "no demanding placement judgement of an unknown place (wide)"
      ).toBeGreaterThan(0)
      expect(
        wideDemands.org,
        "no demanding placement judgement in a view of organizations (wide)"
      ).toBeGreaterThan(0)
    },
    budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
  )

  it(
    "judges a window with a page size of its own (pinned seed)",
    async () => {
      wideDemands.any = {}
      const run = propertyRun("core-model/sized", { seed: 1, runs: WRITE_RUNS })
      runState.pinnedRandom = innerSeed(run, true)
      try {
        await fc.assert(
          fc.asyncProperty(
            fc.array(WIDE_STEP.map(sized), {
              minLength: 10,
              maxLength: 80,
              size: "max",
            }),
            fc.boolean(),
            fc.boolean(),
            (steps, preloaded, beforeWrite) =>
              modelRun(
                runModel(
                  steps,
                  preloaded,
                  "full",
                  [],
                  true,
                  true,
                  true,
                  REVALIDATE_MS,
                  true,
                  { beforeWrite, wide: {} }
                )
              )
          ),
          {
            ...run,
            ...interruptWithin(
              budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
            ),
          }
        )
      } finally {
        runState.pinnedRandom = true
      }
      if (searching) return
      expect(
        wideDemands.any[SIZED_WINDOW] ?? 0,
        "no demanding placement judgement in the window with its own page size"
      ).toBeGreaterThan(0)
    },
    budgetFor(RIGHTS_BUDGET_MS, WRITE_RUNS, PROPERTIES)
  )

  // Вікно спокою О4 закріплений сид ширини зачіпає лише випадково: стан дає
  // спрямований прогін того самого профілю, окремо від його лічильників.
  it("judges a step in an idle window of a wide run", async () => {
    runState.idleChecks = 0
    await modelRun(
      runModel(
        IDLE_WIDE,
        true,
        "full",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        true,
        { beforeWrite: false, wide: {} }
      )
    )
    expect(
      runState.idleChecks,
      "no step in an idle window (wide)"
    ).toBeGreaterThan(0)
  })
})

// Межа часу властивості (обв'язка): прогін понад бюджет тесту червоний сам і
// не продовжується у фоні в наступному тесті.
describe("the time budget of a property", () => {
  const SMALL_BUDGET_MS = 3_000
  // Закріплений сид: самотест бюджету ганяє справжню модель, а режим сидів
  // воріт — лише закріплені (випадковий сид знайшов червоний #496).
  const TIME_BUDGET_SEED = 20261127
  let started = 0
  let finished = 0
  const counted = fc.asyncProperty(
    fc.array(STEP, { minLength: 10, maxLength: 80, size: "max" }),
    fc.boolean(),
    fc.constantFrom<Profile>("full", "scroll", "burial"),
    (steps, preloaded, profile) => {
      started++
      return modelRun(
        // Без О1–О4 й оракула розміщення: кількість прогонів тут залежить від
        // швидкості машини, а судять лише закріплені сиди.
        runModel(
          steps,
          preloaded,
          profile,
          [],
          true,
          false,
          false,
          REVALIDATE_MS,
          false
        ).finally(() => {
          finished++
        })
      )
    }
  )

  it(
    "fails a property that outlives its budget as an interrupt",
    async () => {
      await expect(
        fc.assert(counted, {
          ...fixedRun(TIME_BUDGET_SEED, 1_000_000),
          ...interruptWithin(SMALL_BUDGET_MS),
        })
      ).rejects.toThrow(/interrupted/i)
    },
    SMALL_BUDGET_MS
  )

  it("leaves no run of it going in the next test", async () => {
    // Перерваний прогін осів ще в своєму тесті: ядро й таймери закрито там.
    expect(finished, "the interrupted run is still in flight").toBe(started)
    const at = started
    for (let i = 0; i < 50; i++)
      await new Promise<void>((resolve) => setImmediate(resolve))
    expect(started, "a run started after its test ended").toBe(at)
    expect(vi.getTimerCount()).toBe(0)
  })
})

// Відмова сервера з відкатом і повторюваним кодом (`busy`, `not_applied`) —
// єдина відповідь моделі, після якої `retry` доступний (client-write.md «Помилки»): спрямований
// прогін, щоб дія повтору ядра судилась і поза випадковим пошуком.
describe("core model: retry after a rolled-back busy refusal", () => {
  it("retries the refused update and the retry writes", async () => {
    const steps: Step[] = [
      { t: "sub", v: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "update", k: 0, lazy: false, base: 0 },
      { t: "run", pick: 0, how: "busy", at: 0 },
      { t: "time", ms: 6000 },
      { t: "act", k: 0, act: "retry" },
      { t: "run", pick: 0, how: "ok", at: 0 },
    ]
    const before = runState.retried
    await modelRun(runModel(steps, false, "full", [], true))
    // `retry` запропоновано й він надіслав другий `run`: без цього крок `act`
    // мовчки пропускає повтор, і прогін зелений без дії, яку судить.
    expect(runState.retried - before).toBe(1)
  })
})
