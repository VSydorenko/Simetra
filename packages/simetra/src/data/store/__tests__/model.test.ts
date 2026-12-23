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
  STEP,
  type Profile,
  type Step,
} from "./core-model-steps"
import {
  runState,
  wideDemands,
  runModel,
  RUNS,
  WRITE_RUNS,
  property,
  wideProperty,
  writeProperty,
  BUDGET_MS,
  RIGHTS_BUDGET_MS,
  searchOracles,
  assertPlacementJudged,
  judgedRun,
} from "./core-model"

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

describe("core model", () => {
  it(
    "holds the invariants over random interleavings",
    async () => {
      runState.tickReads = 0
      runState.idleChecks = 0
      await fc.assert(
        property([], true, false, false, REVALIDATE_MS, searchOracles),
        {
          numRuns: RUNS,
          ...interruptWithin(BUDGET_MS),
        }
      )
      // Без тактів із читанням інваріанти планувальника порожні.
      expect(runState.tickReads, "no tick with a read").toBeGreaterThan(0)
      // О4 судять закріплений прогін або пошук; тут його кроків може не бути.
      if (searchOracles)
        expect(
          runState.idleChecks,
          "no step in an idle window"
        ).toBeGreaterThan(0)
    },
    BUDGET_MS
  )

  it(
    "judges O1–O4 over the pinned seed (plain)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.idleChecks = 0
      resetPlacementCounters()
      runState.pinnedRandom = !searchOracles
      try {
        await fc.assert(property(), {
          numRuns: RUNS,
          ...judgedRun("plain"),
          ...interruptWithin(BUDGET_MS),
        })
      } finally {
        runState.pinnedRandom = false
      }
      assertEvaluated(runState.o2Checks, "the plain property")
      assertO3Evaluated(runState.o3Checks, "the plain property")
      assertPlacementJudged(
        "plain",
        ["full-load", "window-page", "hydration", "made-visible"],
        ["4", "5", "14"]
      )
      expect(
        runState.idleChecks,
        "no step in an idle window (plain)"
      ).toBeGreaterThan(0)
    },
    BUDGET_MS
  )

  // Каталог зі знімком прав: ті самі кроки й кроки знімка — втрата
  // пари, звуження, без змін, збій, утримана відповідь, читання до знімка,
  // інший користувач. Без прав прогін вище лишається тим самим (насіння
  // самотесту й регресій не зсуваються).
  it(
    "holds the invariants with the rights snapshot",
    async () => {
      runState.tickReads = 0
      await fc.assert(
        property([], true, true, false, REVALIDATE_MS, searchOracles),
        {
          numRuns: RUNS,
          ...interruptWithin(RIGHTS_BUDGET_MS),
        }
      )
      expect(runState.tickReads, "no tick with a read").toBeGreaterThan(0)
    },
    RIGHTS_BUDGET_MS
  )

  it(
    "judges O1–O4 over the pinned seed (rights snapshot)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.idleChecks = 0
      resetPlacementCounters()
      runState.pinnedRandom = !searchOracles
      try {
        await fc.assert(property([], true, true), {
          numRuns: RUNS,
          ...judgedRun("rights"),
          ...interruptWithin(RIGHTS_BUDGET_MS),
        })
      } finally {
        runState.pinnedRandom = false
      }
      assertEvaluated(runState.o2Checks, "the rights property")
      assertO3Evaluated(runState.o3Checks, "the rights property")
      assertPlacementJudged(
        "rights",
        ["full-load", "window-page", "hydration", "made-visible"],
        []
      )
      expect(
        runState.idleChecks,
        "no step in an idle window (rights)"
      ).toBeGreaterThan(0)
    },
    RIGHTS_BUDGET_MS
  )

  // Приймач сигналів: ті самі кроки й кроки знімка прав плюс сигнали
  // каналу змін у будь-якому порядку з дублями, приєднання з `recovered` і
  // без, розриви, відмови каналу й з'єднання. Прогони без сигналів не
  // змінюються (їхні насіння самотесту й регресій не зсуваються).
  it(
    "holds the invariants with the signal receiver",
    async () => {
      runState.tickReads = 0
      await fc.assert(
        property([], true, true, true, REVALIDATE_MS, searchOracles),
        {
          numRuns: RUNS,
          ...interruptWithin(RIGHTS_BUDGET_MS),
        }
      )
      expect(runState.tickReads, "no tick with a read").toBeGreaterThan(0)
    },
    RIGHTS_BUDGET_MS
  )

  it(
    "judges O1–O4 over the pinned seed (signal receiver)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.idleChecks = 0
      resetPlacementCounters()
      runState.pinnedRandom = !searchOracles
      try {
        await fc.assert(property([], true, true, true), {
          numRuns: RUNS,
          ...judgedRun("signals"),
          ...interruptWithin(RIGHTS_BUDGET_MS),
        })
      } finally {
        runState.pinnedRandom = false
      }
      assertEvaluated(runState.o2Checks, "the signals property")
      assertO3Evaluated(runState.o3Checks, "the signals property")
      assertPlacementJudged(
        "signals",
        ["full-load", "window-page", "hydration", "made-visible"],
        ["4", "5"]
      )
      expect(
        runState.idleChecks,
        "no step in an idle window (signals)"
      ).toBeGreaterThan(0)
    },
    RIGHTS_BUDGET_MS
  )

  // Профіль запису: запис із чергою ключа поверх
  // кроків сигналів і прав; Ж1–Ж2 судить модуль моделі запису. Старі
  // прогони не змінюються (їхні сиди не зсуваються).
  it(
    "holds the write invariants over random interleavings",
    async () => {
      runState.tickReads = 0
      resetWriteCounters()
      // Джитер профілю запису закріплено LCG із засівом 35, тож засів
      // fast-check і шлях відтворюють падіння; пошук лишає справжній random.
      runState.pinnedRandom = !searchOracles && WRITE_JITTER_SEED
      try {
        await fc.assert(writeProperty(searchOracles), {
          numRuns: WRITE_RUNS,
          ...interruptWithin(RIGHTS_BUDGET_MS),
        })
      } finally {
        runState.pinnedRandom = false
      }
      expect(runState.tickReads, "no tick with a read").toBeGreaterThan(0)
      // Повтор версійного шляху рідкий (запис з базою, відмова версії й
      // перечитування з рядком): його лічильник судить закріплений сид, тут
      // він на новому сиді міг би бути нулем без дефекту.
      expect(
        writeCounters.equalToBase,
        "no field equal to its base sent (random)"
      ).toBeGreaterThan(0)
    },
    RIGHTS_BUDGET_MS
  )

  it(
    "judges O1–O4 and the write oracles over the pinned seed (write)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.idleChecks = 0
      resetWriteCounters()
      resetPlacementCounters()
      resetCoreJournalJudgements()
      runState.pinnedRandom = !searchOracles
      try {
        await fc.assert(writeProperty(true), {
          numRuns: WRITE_RUNS,
          ...judgedRun("write"),
          ...interruptWithin(RIGHTS_BUDGET_MS),
        })
      } finally {
        runState.pinnedRandom = false
      }
      assertEvaluated(runState.o2Checks, "the write property")
      assertO3Evaluated(runState.o3Checks, "the write property")
      assertPlacementJudged(
        "write",
        ["full-load", "window-page", "own-create", "made-visible"],
        ["5", "9"]
      )
      expect(
        runState.idleChecks,
        "no step in an idle window (write)"
      ).toBeGreaterThan(0)
      // Ж1–Ж2 судили свої стани: поле, рівне базі, і повтор версійного шляху.
      expect(
        writeCounters.equalToBase,
        "no field equal to its base sent (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.secondRuns,
        "no second run of the version path (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.fieldsRefusals,
        "no conflict fields from the fake's CAS (pinned)"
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
      if (!searchOracles) assertCoreJournalJudged()
    },
    RIGHTS_BUDGET_MS
  )

  // Профіль ширини оракула розміщення (спека #792 §5.1): нові
  // вигляди хвоста `SPECS` судяться, а умова 2, `full` понад межу, вигляд
  // організацій і ключ сторінки вікна дають вимогливі судження.
  it(
    "judges the placement oracle over the wide views (pinned seed)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      resetWriteCounters()
      resetPlacementCounters()
      wideDemands.cond1 = {}
      wideDemands.any = {}
      wideDemands.org = 0
      runState.pinnedRandom = !searchOracles
      try {
        await fc.assert(wideProperty(), {
          numRuns: WRITE_RUNS,
          ...judgedRun("wide"),
          ...interruptWithin(RIGHTS_BUDGET_MS),
        })
      } finally {
        runState.pinnedRandom = false
      }
      assertEvaluated(runState.o2Checks, "the wide property")
      assertO3Evaluated(runState.o3Checks, "the wide property")
      assertPlacementJudged(
        "wide",
        [
          "full-load",
          "window-page",
          "full-over",
          "own-create",
          "hydration",
          "made-visible",
        ],
        ["4", "5", "7", "9", "13"]
      )
      if (searchOracles) return
      // Нові вигляди судились: умова 1 у `full` задач за
      // `rank` і в `full` організацій за `name`, вимогливе судження у
      // вікні з фільтром, умова 2, розміщення `full` понад межу, вигляд
      // організацій і ключ, поставлений сторінкою вікна.
      expect(
        wideDemands.cond1[STATUS_FULL] ?? 0,
        "no demanding placement judgement of condition 1 in the full view of tasks by rank (wide)"
      ).toBeGreaterThan(0)
      expect(
        wideDemands.cond1[ORG_FULL] ?? 0,
        "no demanding placement judgement of condition 1 in the full view of organizations by name (wide)"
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
        placementCounters.demanded2,
        "no demanding placement judgement of condition 2 (wide)"
      ).toBeGreaterThan(0)
      expect(
        wideDemands.org,
        "no demanding placement judgement in a view of organizations (wide)"
      ).toBeGreaterThan(0)
      expect(
        placementCounters.demandedBy["window-page"],
        "no demanding placement judgement of a key placed by a window page (wide)"
      ).toBeGreaterThan(0)
    },
    RIGHTS_BUDGET_MS
  )

  // Вікно спокою О4 закріплений сид ширини зачіпає лише випадково: стан дає
  // спрямований прогін того самого профілю, окремо від його лічильників.
  it("judges a step in an idle window of a wide run", async () => {
    runState.idleChecks = 0
    runState.pinnedRandom = true
    try {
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
    } finally {
      runState.pinnedRandom = false
    }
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
          seed: TIME_BUDGET_SEED,
          numRuns: 1_000_000,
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
