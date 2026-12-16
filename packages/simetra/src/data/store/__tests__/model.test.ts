import fc from "fast-check"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { type DefectFlag } from "../core"
import { REJOIN_JITTER_MS } from "../receiver"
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
  REVALIDATE_MS,
  STATUS_FULL,
  ORG_FULL,
  WIDE_WINDOW,
  type Step,
  STEP,
  SIGNAL_STEP,
  ModelFailure,
  type Profile,
} from "./core-model-steps"
import {
  runState,
  wideDemands,
  LONG_INTERVAL_MS,
  o3Skipped,
  o3Judged,
  runModel,
  RUNS,
  WRITE_RUNS,
  SELF_CHECK_RUNS,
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
 * Модельний тест ядра — гейт блоку (спека П4-B §11,
 * §12). Випадкові переплетення над фейковим сервером з історією: утримання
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
      await fc.assert(writeProperty(searchOracles), {
        numRuns: WRITE_RUNS,
        ...interruptWithin(RIGHTS_BUDGET_MS),
      })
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
        writeCounters.inherited,
        "no cell inherited from a predecessor judged (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.fieldsRefusals,
        "no conflict fields from the fake's CAS (pinned)"
      ).toBeGreaterThan(0)
      // #645: доказ бази над попередником з `baseValues` (Р-645-4/5/6).
      expect(
        writeCounters.proofAccepted,
        "no proof accepted over a based predecessor in a beforeWrite run (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.proofRefused,
        "no proof refused over a based predecessor without beforeWrite (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.proofChained,
        "no proof through the chain of Р-645-5 (pinned)"
      ).toBeGreaterThan(0)
      expect(
        writeCounters.rebasedLinks,
        "no rebased link whose successor sent the caller's version (pinned)"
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
        writeCounters.removedErasures,
        "no queue erased by a repeated «no row» judged (pinned)"
      ).toBeGreaterThan(0)
      // Кожна дія запису осіла `ok`; рядок власного `create` судився в
      // складі вигляду; помилка викликача кинула синхронно (§7.1).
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
    },
    RIGHTS_BUDGET_MS
  )

  // Профіль ширини оракула розміщення (B0 #796, Р-796-3, Р-796-5): нові
  // вигляди хвоста `SPECS` судяться, а умова 2, `full` понад межу, вигляд
  // організацій і ключ сторінки вікна дають вимогливі судження.
  it(
    "judges the placement oracle over the wide views (pinned seed)",
    async () => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      runState.idleChecks = 0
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
      expect(
        runState.idleChecks,
        "no step in an idle window (wide)"
      ).toBeGreaterThan(0)
      if (searchOracles) return
      // Нові вигляди судились (Р-796-3, Р-796-5): умова 1 у `full` задач за
      // `status` і в `full` організацій за `name`, вимогливе судження у
      // вікні з фільтром, умова 2, розміщення `full` понад межу, вигляд
      // організацій і ключ, поставлений сторінкою вікна.
      expect(
        wideDemands.cond1[STATUS_FULL] ?? 0,
        "no demanding placement judgement of condition 1 in the full view of tasks by status (wide)"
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

// Фіксовані прогони знайдених контрприкладів: насіння й шлях fast-check
// відтворюють той самий прогін на будь-якій машині.
describe("core model regressions", () => {
  // Ж4 (сид 1, прогін 617): позначка
  // stale-client лягла, поки перечитування підтвердження відмови чекало
  // обмежувача читань. Ядро більше не шле читань застарілого об'єкта (ядро
  // даних «Звірка сумісності й контракт сесії»): перечитування осідає локальною
  // відмовою без запиту, і наступник черги стартує. Модель вважала
  // перечитування певним (`pending`), бо фейк жодного читання ключа не бачив.
  it("a confirming re-read of a stale-client object does not hold the key queue by the model", async () => {
    const steps: Step[] = [
      { t: "rights", what: "lose", object: 0, scope: 0 },
      { t: "update", k: 0, lazy: false, base: 0 },
      { t: "cancelAhead", pick: 0 },
      { t: "write", k: 2, lazy: false, base: 0, based: false, same: false },
      { t: "sub", v: 6 },
      { t: "onMutation", pick: 0, what: "purge" },
      { t: "answer", pick: 2, how: "missing", at: 1 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "cancelAhead", pick: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "stale", org: false },
    ]
    await modelRun(
      runModel(steps, true, "full", [], true, true, true, REVALIDATE_MS, true, {
        beforeWrite: false,
      })
    )
  })

  // Спрямований прогін (§6.5 «Суд власного запису»):
  // відмова `unknown` ключа чекає користувача, поки наступники черги
  // осідають `ok` із заголовком, якого фільтр вигляду 6 не приймає. Рядок
  // лишається у вигляді, доки відмову не розв'язано (`dismiss`), і виходить
  // у мить розв'язання; у вигляді 5 він стоїть на місці з `needsRefresh`
  // (поле сортування змінилось відносно значення до першого запису черги).
  it("the own write rejected by the filter stays while a refusal of its key awaits the user, leaves on dismiss", async () => {
    const steps: Step[] = [
      { t: "sub", v: 6 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "update", k: 0, lazy: true, base: 0 },
      { t: "run", pick: 0, how: "unavailable", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "write", k: 0, lazy: false, base: 0, based: false, same: false },
      { t: "follow", pick: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "act", k: 0, act: "dismiss" },
    ]
    resetWriteCounters()
    await modelRun(
      runModel(
        steps,
        true,
        "full",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        { beforeWrite: false }
      )
    )
    expect(writeCounters.ownLeft, "no own row left by the filter").toBe(1)
  })

  // §6.5 «Суд власного запису», інваріант 19: сиди
  // 607855367 і 1865787599 випадкової властивості запису. Наступник черги
  // ключа (`follow`, `cancelAhead` над відмовою, яку скасовано) пише
  // заголовок, якого фільтр вигляду 6 не приймає; по спорожнінні черги
  // рядок виходить зі складу — дія користувача, а не порушення стабільності.
  it.each([
    {
      seed: 607855367,
      steps: [
        { t: "slow", v: 6 },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "unsub", v: 0, release: false },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "unavailable", at: 0 },
        { t: "churn", v: 0, scroll: false },
        { t: "markStale", k: 0, plus: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "follow", pick: 0 },
        { t: "own", scope: 0, high: false },
        { t: "access", which: 0 },
      ],
      preloaded: false,
    },
    {
      seed: 1865787599,
      steps: [
        { t: "join", ch: 0, recovered: false },
        { t: "page", w: 0, dir: "after" },
        { t: "sub", v: 6 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "act", k: 0, act: "retry" },
        { t: "update", k: 3, lazy: false, base: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "cancelAhead", pick: 0 },
        { t: "purgeKey", org: false, k: 0 },
        { t: "update", k: 0, lazy: false, base: 0 },
      ],
      preloaded: true,
    },
  ] satisfies { seed: number; steps: Step[]; preloaded: boolean }[])(
    "the own write rejected by the filter leaves view 6 once its key queue is empty (seed $seed)",
    async ({ steps, preloaded }) => {
      resetWriteCounters()
      await modelRun(
        runModel(
          steps,
          preloaded,
          "full",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          false,
          { beforeWrite: false }
        )
      )
      expect(writeCounters.ownLeft, "no own row left by the filter").toBe(1)
    }
  )
  // Задача 14, раунд 2: перша правка ліниве поле підтверджує
  // перечитуванням, перед яким прийшов чужий запис; друга, з клітинкою від
  // першої, звіряє її з рядком перечитування й шле його версію, а не
  // успадковану. Її `ok` не доводить проміжку від версії викликача, тож
  // позначка позаду шле версію викликача, і модель не чекає успадкованої.
  it("a predecessor that sent the version of its checked row, not the inherited one, gives no chain base", async () => {
    const steps: Step[] = [
      { t: "sub", v: 2 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "update", k: 0, lazy: true, base: 0 },
      { t: "update", k: 0, lazy: true, base: 0 },
      { t: "mark", k: 0, mark: true, base: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "edit", k: 0, title: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
    ]
    await modelRun(
      runModel(
        steps,
        false,
        "full",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        { beforeWrite: false }
      )
    )
  })
  // Позаду власного `update`, що осів `ok` на ключі, який
  // права звузили (рядок відповіді не записано), наступник шляху версії
  // слав версію викликача й діставав `conflict` між своїми правками (§7.1
  // «Черга ключа»).
  it("a version-path successor sends the version the server answered for its own predecessor", async () => {
    const steps: Step[] = [
      { t: "update", k: 3, lazy: false, base: 0 },
      { t: "update", k: 3, lazy: false, base: 0 },
      { t: "rights", what: "narrow", object: 0, scope: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "ahead", pick: 0, own: false },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "slow", v: 0 },
      { t: "access", which: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "ahead", pick: 0, own: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "onMutation", pick: 0, what: "remove" },
    ]
    await modelRun(
      runModel(
        steps,
        true,
        "burial",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        { beforeWrite: false }
      )
    )
  })
  // Сид 1387297005 випадкової властивості запису,
  // мінімізовано: перший власний запис черги (`markDeletion`) отримав
  // відповідь `run` над рядком без видимих значень (крок 3 сховав його), тож бази суду
  // поля сортування немає ні в ядра, ні в моделі. Заголовок `a7` — чужа правка, яку принесло читання за ключем
  // (до #691).
  it("does not judge the sort field of a queue whose first own write found the row hidden (seed 1387297005)", async () => {
    const steps: Step[] = [
      { t: "rights", what: "lose", object: 1, scope: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 1, how: "stale", at: 0 },
      { t: "answer", pick: 7, how: "missing", at: 4 },
      { t: "mark", k: 0, mark: false, base: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 1, how: "stale", at: 0 },
      { t: "onMutation", pick: 0, what: "edit" },
      { t: "write", k: 0, lazy: true, base: 0, based: true, same: false },
      { t: "answer", pick: 0, how: "stale", at: 0 },
    ]
    await modelRun(
      runModel(
        steps,
        true,
        "full",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        { beforeWrite: false }
      )
    )
  })
  // Задача 19, рев'ю 1: база — лише з відповіді `run`, не з виклику.
  // `markDeletion` викликано над показаним рядком, але до відповіді його
  // `run` читання сховало рядок (`missing`): ядро бази не має, модель теж.
  it("does not judge the sort field when the row was shown at the call but hidden at the run answer", async () => {
    const steps: Step[] = [
      { t: "rights", what: "lose", object: 1, scope: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 1, how: "stale", at: 0 },
      { t: "mark", k: 0, mark: false, base: 0 },
      { t: "answer", pick: 7, how: "missing", at: 4 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 1, how: "stale", at: 0 },
      { t: "onMutation", pick: 0, what: "edit" },
      { t: "write", k: 0, lazy: true, base: 0, based: true, same: false },
      { t: "answer", pick: 0, how: "stale", at: 0 },
    ]
    await modelRun(
      runModel(
        steps,
        true,
        "full",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        { beforeWrite: false }
      )
    )
  })
  // Задача 19, рев'ю 1: база — від виклику, чиє підтвердження перше в
  // прогоні черги, а не від першого викликаного. A (`markDeletion` над
  // показаним рядком) відмовлено `unavailable`; рядок сховано (`hide`), B у
  // черзі позаду A змінює поле сортування й отримує відповідь `run` над
  // схованим рядком, а підтверджується після його повернення: ядро бази не
  // має (`prior` B невідомий), модель теж — суд настає з `dismiss` відмови A.
  // K4 — останній у порядку вигляду 5 і лишається останнім, а перечитування
  // відповідають станом на мить запиту: `needsRefresh` не ставить системне
  // перечитування, тож база від A (перший викликаний) дала б червоний.
  it("takes the sort baseline from the call whose confirmation opens the queue run, not the first call", async () => {
    const steps: Step[] = [
      { t: "mark", k: 3, mark: false, base: 0 },
      { t: "write", k: 3, lazy: false, base: 0, based: false, same: false },
      { t: "run", pick: 0, how: "unavailable", at: 0 },
      { t: "hide", org: false, k: 3 },
      { t: "answer", pick: 3, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "act", k: 3, act: "dismiss" },
    ]
    await modelRun(
      runModel(
        steps,
        true,
        "full",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        { beforeWrite: false }
      )
    )
  })
  // `run` власного `create` летить, об'єкт стає `stale-client`, відповідь `ok` кладе
  // новий рядок першим у живе вікно. Позначка ховає значення всіх рядків
  // об'єкта (ядро даних «Звірка сумісності й контракт сесії»), тож і цей рядок
  // — схований слот без значень.
  it("hides the values of a row an own create placed after stale-client", async () => {
    const steps: Step[] = [
      { t: "sub", v: 11 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "own", scope: 0, high: false },
      { t: "stale", org: false },
    ]
    await modelRun(
      runModel(
        steps,
        false,
        "full",
        [],
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        {
          beforeWrite: false,
        }
      )
    )
  })
  // Явні кроки: усічені шляхи реплеїв нижче не доводять, що без виправлення
  // прогін червоний. Завантаження вигляду відкинуто за епохою, далі його
  // перечитує `return` — модель не мусить вважати вигляд «у польоті».
  // Пауза повтору береться з `sync()` (строк із причиною `retry`): `return` під
  // час живої паузи, відповіді й плин часу — модель і ядро згодні, чи вигляд
  // у польоті, на кожному кроці.
  // Явні кроки того ж реплею: `sub` на прихованій вкладці ставить завантаження в
  // чергу (M6 з причиною `mount`); його старт — наслідок дії, не вкладка у спокої.
  it("does not take a queued `mount` load on a hidden tab for a tab at rest", async () => {
    const steps: Step[] = [
      { t: "suspend" },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "epoch", which: 1 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "epoch", which: 2 },
      { t: "sub", v: 10 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "churn", v: 1, scroll: false },
      { t: "epoch", which: 1 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "purgeScope", org: false, scope: 0 },
      { t: "due" },
    ]
    await modelRun(runModel(steps, true, "burial", [], true, true, false))
  })

  // Нестабільний за природою: джитер перемикання епохи (`Math.random`). Той самий
  // прогін 40 разів: модель не мусить розходитися з ядром, коли пауза повтору
  // стоїть у `sync()` поруч із строком об'єкта.
  it("keeps the model and the core agreed on the retry pause beside an object timer", async () => {
    const steps: Step[] = [
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "sub", v: 0 },
      { t: "churn", v: 0, scroll: true },
      { t: "epoch", which: 1 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "epoch", which: 2 },
      { t: "answer", pick: 2, how: "missing", at: 0 },
      { t: "epoch", which: 1 },
      { t: "edit", k: 0, title: 0 },
      { t: "answer", pick: 0, how: "stale", at: 2 },
      { t: "answer", pick: 6, how: "missing", at: 0 },
      { t: "sub", v: 2 },
      { t: "revalidate", org: false, visibleOnly: true },
      { t: "answer", pick: 2, how: "stale", at: 0 },
      { t: "page", w: 1, dir: "after" },
      { t: "return", minAge: 1000 },
    ]
    for (let i = 0; i < 40; i++) {
      await modelRun(runModel(steps, false, "scroll", [], true, false, false))
      await settleRuns()
    }
  }, 120_000)

  // Строк рядка зник у мить строку, бо тримач (вигляд) пішов: не прострочена
  // обіцянка, а названий стан «немає тримача».
  it("does not owe a row deadline that left with its released holder", async () => {
    const steps: Step[] = [
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "answer", pick: 1, how: "missing", at: 0 },
      { t: "churn", v: 1, scroll: false },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
      { t: "unsub", v: 1, release: true },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "sub", v: 2 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "unsub", v: 0, release: true },
    ]
    await modelRun(runModel(steps, true, "scroll", [], true, true, true))
  })

  // Без хвоста `{ time 5000 }, answer`: після нескінченного штучного циклу
  // відкидань вимога рядка `version-epoch-switched` переживає обмежений виняток
  // (родина рядка 19 §5.14, SK-4) — див. #361. Це випадок списку, не виняток.
  it("agrees with the core on a view in the M8 retry pause", async () => {
    const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
    const refresh: Step = { t: "refresh", v: 0, showNew: false }
    const steps: Step[] = [
      { t: "sub", v: 0 },
      answer,
      { t: "epoch", which: 1 },
      refresh,
      answer,
      { t: "epoch", which: 2 },
      refresh,
      answer,
      { t: "epoch", which: 1 },
      refresh,
      answer,
      { t: "return", minAge: 1000 },
      answer,
      { t: "time", ms: 500 },
      answer,
      answer,
    ]
    await modelRun(runModel(steps, false, "full", [], true, false, false))
  })

  it("`return` rereads a view whose load was discarded and never retried", async () => {
    const steps: Step[] = [
      { t: "closeInFlight" },
      { t: "race", group: 5, settle: "now" },
      { t: "gap", k: 0, remove: false },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
      { t: "churn", v: 0, scroll: false },
      { t: "return", minAge: 1000 },
    ]
    await modelRun(runModel(steps, false, "full", [], true, true, true))
  })

  // #465: завантаження користувача вигляду 5 вже осіло (`applied`; рядки пари
  // за бар'єром знімка не записано), а знімок прав, що прийшов до кінця польоту,
  // прибирає пару. `purge` не мусить перезапускати завантаження, відповідь якого
  // вже записано: інакше системний перезапуск `mount` змінює склад без дії
  // користувача. Профіль `burial` тримає `full` через `churn`.
  it("does not restart a load whose answer already settled when a purge follows (#465)", async () => {
    const steps: Step[] = [
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "move", k: 0 },
      { t: "churn", v: 5, scroll: false },
      { t: "churn", v: 8, scroll: false },
      { t: "purgeKey", org: false, k: 0 },
      { t: "answer", pick: 1, how: "stale", at: 0 },
      { t: "sub", v: 5 },
      { t: "answer", pick: 6, how: "stale", at: 0 },
      { t: "race", group: 2, settle: "now" },
      { t: "rights", what: "narrow", object: 0, scope: 0 },
      { t: "answer", pick: 6, how: "stale", at: 0 },
      { t: "rights", what: "hold", object: 0, scope: 0 },
      { t: "rights", what: "narrow", object: 0, scope: 1 },
    ]
    await modelRun(runModel(steps, false, "burial", [], true, true, false))
  })

  // #604: знімок, що знову відкриває пару, лишає старшим читанням підлогу
  // поховання об'єкта, а не надгробок пари: прохід звуження наступного знімка
  // витісняє надгробок пари (`tombstonesMax`), і відповідь читання, що
  // стартувало до заборони, записала б рядок пари схованим горизонтом.
  it("keeps a reopened pair from a read older than its denial after the pair tombstone is evicted (#604)", async () => {
    const steps: Step[] = [
      { t: "race", group: 3, settle: "later" },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "unsub", v: 5, release: false },
      { t: "churn", v: 1, scroll: false },
      { t: "rights", what: "narrow", object: 0, scope: 0 },
      { t: "rights", what: "hold", object: 2, scope: 1 },
      { t: "rights", what: "same", object: 0, scope: 0 },
      { t: "rehydrate" },
      { t: "act", k: 0, act: "retry" },
      { t: "unsub", v: 0, release: false },
      { t: "update", k: 0, lazy: false, base: 0 },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "onMutation", pick: 0, what: "edit" },
      { t: "rights", what: "hold", object: 0, scope: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "race", group: 0, settle: "now" },
      { t: "sub", v: 0 },
    ]
    await modelRun(runModel(steps, true, "full", [], true, true, true))
  })

  it.each([
    // #312: явний `revalidate` над виглядом у польоті після `unavailable`/`resume`.
    {
      issue: 312,
      seed: -568825302,
      path: "884:11:11:14:15:17:21:21:21:24:23:23:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13",
    },
    // #114: write-back результату `run`, що стартував до знову відкритої
    // пари, коли її надгробок витіснено (горизонт кошика пари).
    {
      issue: 114,
      rights: true,
      seed: -1706902252,
      path: "5727:5:10:14:14:18:22:27:29:29:33:42:38:21:40:44:43:44:48:47:48:49:17:47:48:42:26:35:34:34:31:31:31:31:31:31:31:31:31:31:31:31:31:32:32:32:32:32:32",
    },
    {
      issue: 114,
      rights: true,
      seed: -1180098105,
      path: "3643:2:6:16:16:16:16:19:3:14:22:22:25:28:15:28:27:28:32:33:34:33:34:37:39:42:41:25:35:37:40:42:42:34:38:36:34:35:35:37:37:39:41:40:41:41:41:41:41:40:38:37",
    },
    // #114: рядки ТЧ старшої версії власника за новішою шапкою, що переїхала
    // в дозволений скоуп.
    {
      issue: 114,
      rights: true,
      seed: 843533137,
      path: "9974:2:2:8:2:3:5:5:14:14:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10",
    },
    // #114: рядки ТЧ читання, старшого за знову відкриту пару, коли її
    // надгробок витіснено, а шапку в сховищі записало новіше читання.
    {
      issue: 114,
      rights: true,
      seed: 206032993,
      path: "7554:3:2:5:5:9:10:12:17:19:21:20:21:33:27:26:31:32:32:32:42:44:45:52:58:55:61:59:59:58:59:59:64:22:7:11:1:0:16:10:8:19:19:21:21:16:16:21:13:12:13:13:13:13:13:13:13:13:13:13",
    },
    // #114: мутація, яку ядро осіло відповіддю іншого запиту того самого
    // такту до зміни користувача, — не «осідання після закриття».
    {
      issue: 114,
      rights: true,
      seed: 1736980771,
      path: "2032:4:1:11:11:11:16:17:23:23:28:29:29:35:35:43:43:47:42:47:49:49:54:60:61:61:61:65:48:49:54:41:61:66:65:65:69:57:62:62:64:60:61:61:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38",
    },
    // #114: рядки ТЧ без відомого скоупу, що прослизнули з репліки, яка
    // відстає в правах, прибирає й заміна, де об'єкт нічого не втратив.
    {
      issue: 114,
      rights: true,
      seed: 1407422309,
      path: "9302:4:1:9:11:14:18:22:24:27:29:36:43:43:46:47:51:51:14:14:14:29:18:16:24:29:28:28:31:31:27:27:27:27:27:29:28:28:28:29:28:29:29:29:29:29",
    },
    // #114: такт і хвиля приєднання займають обмежувач читань перед
    // збіжністю, і частина `rights` збіжності не доходить до сервера.
    {
      issue: 114,
      signals: true,
      seed: 929198240,
      path: "4036:7:7:11:12:22:25:24:29:31:35:35:26:6:30:35:26:24:24:26:25:31:32:32:35:36:47:46:54:37:31:50:51:56:56:60:64:68:22:3:28:35:35:36:33:30:29:28:29:29:33:33:33:33:33:33:35:36:28:34:38:38",
    },
    // #114: відповідь читання за ключем, старша за завантаження `full`, лягла
    // після нього (розбіжне «рядка немає», П15): відхилений рядок відповіді
    // завантаження не лишає складу без нього після збіжності.
    {
      issue: 114,
      signals: true,
      seed: 1071874945,
      path: "1376:4:0:8:12:13:15:17:22:20:22:23:24:21:19:21:21:22:22:2:5:5:17:17:17:17:17:17:18:19:19:19:19:23:23:24",
    },
    // #114: сторінка, що стартувала до вимоги пачки сигналів, не повторюється
    // за чужою вимогою (§8.4, п. 7: сторінка підтверджує лише себе) — інакше
    // повтор заміняє сторінку й змінює склад без дії користувача.
    {
      issue: 114,
      signals: true,
      seed: -518023336,
      path: "9307:4:1:4:11:8:19:20:5:3:16:11:14:16:11:19:19:19:11:11:9:9:8:8:8:17:8:9:8:9:11:8:11:12:11:8:10:10",
    },
    // #114: вимога складу, що лишилась на прихованій вкладці, сильніша за
    // вік — `resume()` читає вигляд і молодшим за `resumeMinIntervalMs`.
    {
      issue: 114,
      signals: true,
      seed: -1610915587,
      path: "7505:2:3:5:5:22:14:3:5:9:9:11:10:13:12:12:13:19:18:18:18:18:7:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:9",
    },
    // #374: сторінка вікна лягла в `settleRights` того самого кроку, що й purge
    // пари, — сума двох дозволених причин для правила стабільності.
    {
      issue: 374,
      rights: true,
      seed: 364721987,
      path: "9750:3:0:4:11:13:18:21:24:24:29:29:31:36:4:3:34:34:38:38:38:42:45:45:48:50:49:49:49:44:44:44:44:44:44:44:44:44:45:3:44:45:45:45:45:45:45:45:45:45:45:45:45:45:45:45",
    },
    // #374: відповідь мінімальної версії до purge, коли надгробки ключа й
    // пари витіснено: приймач мусить судити за горизонтом, як сховища.
    {
      issue: 374,
      signals: true,
      seed: -543971651,
      path: "8357:4:7:18:18:24:27:28:28:28:40:42:36:35:35:39:41:41:42:41:23:29:2:23:25:21:21:21:21:21:21:21:21:21:21:21:21:21:21:21",
    },
    // О2: вигляд, знищений `purge` пари, зберігає вимогу без умови (умова
    // «purged»), і збій першого завантаження — стан, а не дефект.
    {
      issue: "O2 purged view",
      o2: true,
      rights: true,
      signals: true,
      seed: -93404445,
      path: "997:7:3:15:5:11:17:27:16:10:20:10:18:17:21:11:63:11:16:17:36:17:45:56:33:25:30:35:61:47:55:47:46:53:69:53:52:51:53:32:31:47:30:37:21:20:20:22:21:20:20:20:20:20:20:20:20:20:20:20:20:26:20:22:20:21:20:20",
    },
    {
      issue: "O2 min-version row",
      o2: true,
      seed: 2025024491,
      path: "2007:4:2:11:14:18:20:20:20:26:26:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:11",
    },
    {
      issue: "O2 purged owner release",
      o2: true,
      rights: true,
      signals: true,
      seed: 1329672921,
      path: "9819:8:13:17:16:22:24:33:33:41:44:45:48:48:48:48:52:52:52:56:58:53:29:54:52:55:54:55:55:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44",
    },
    // Рядок з вимогою «мінімальна версія» вилучено `purge`, поки читання були в
    // польоті, і прочитано знову: вимога зникла разом із рядком, а не без доказу.
    // Строк зник зі `sync()` на прихованій вкладці: обіцянки більше немає.
    {
      issue: "O2 deadline left sync()",
      o2: true,
      seed: -1703697790,
      path: "9992:4:4:12:12:13:13:16:4:6:10:14:14:21:21:24:13:18:18:18:26:28:16:17:21:22:22:22:24:27:33",
    },
    // О3: ТЧ, чий власник `removed`, і шапку читає лише перечитування шапки.
    {
      issue: "O3 section over a removed owner",
      reach: "section-owner-removed" as const,
      seed: -1579167006,
      path: "37:2:3:5:13:13:21:30:23:22:22:24:29:29:39:38:42:45:43:44:46:48:27:25:25:25:25:25:9:12:2:13:4:7:11:11:11:12:12:12:12:14:13:13:13:12:12:12:12:12",
    },
    // Вигляд, чию паузу повтору модель брала за політ, хоча повтору вже не було:
    // паузу тепер дає строк із причиною `retry` у `sync()`.
    {
      issue: "return rereads a view after a discarded load",
      seed: -565918531,
      path: "1556:2:3:5:15:16:14:13:13:14:14:14:18:18:12",
    },
    {
      issue: "return rereads a view after a discarded load (rights)",
      rights: true,
      seed: -1716810821,
      path: "4910:3:1:0:3:6:12:12:16:17:18:21:26:3:8:13:13:14:20:24:24:24:14",
    },
    {
      issue: "return rereads a view after a discarded load (signals)",
      signals: true,
      seed: 681021836,
      path: "6052:3:2:1:7:9:14:14:16:16:16:22:22:22:26:27:27:30:31:32:32:32:16",
    },
    // О4: черга M6 несе причину `mount` підписки (дія на прихованій вкладці):
    // це не читання вкладки у спокої.
    {
      issue: "O4 queued mount on a hidden tab",
      rights: true,
      seed: -404532396,
      path: "1072:4:0:4:10:15:10:11:36:19:42:81:11:17:48:31:39:35:16:41:52:45:72:13:19:20:20:25:32:39:37:42:41:19:66:31:35:34:63:32:32:35:37:41:35:42:34:34:42:45:45:45:45:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38",
    },
    // CI 45595370220: пауза retry поруч зі строком об'єкта (нестабільний за джитером).
    {
      issue: "pause beside an object timer",
      seed: -998057425,
      path: "5432:3:0:0:1:8:10:11:11:17:21:21:19:26:27:26:36:37:40:26:30:44:40:39:38:38:40:49:58:64:47:45:60:54:43:54:37:56:37:48:62:50:61:42:51",
    },
    // CI 45595370220: строк рядка зник у мить строку разом із тримачем.
    {
      issue: "row deadline left with its holder",
      o2: true,
      signals: true,
      seed: 1459187033,
      path: "2387:6:2:12:12:12:17:9:13:13:13:22:22:27:29:28:28:34:35:35:38:18:5:32:31:31:31:33:38:39:39:39:44:45:45:50:53:56:58:58:63:63:63:67:68:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39",
    },
    // О3: вигляд у довгій паузі повтору відкинутого читання (рядок 18 стану retry).
    {
      issue: "O3 view in a retry pause",
      seed: 958004524,
      path: "1210:2:2:5:15:15:18:7:9:9:10:14:14:16:20:23:23:26:33:32:31:37:3:17:3:31:29:27:26:26:26:26:26:26:27:27:27:27:27:28:28:29:29:30",
    },
    // Пауза повтору — те саме завантаження користувача в польоті: без неї модель
    // губила його номер, і складу, що ріс після повтору, ніхто не виправдовував.
    {
      issue: "user load across a retry pause",
      seed: -997846743,
      path: "6453:1:1:0:8:10:11:13:15:15:17:17:17:19:19:19:20:20:20:20:20:20:20:20:20:21:21:21:21:21:21",
    },
    {
      issue: "O2 purged row returns",
      o2: true,
      seed: 968292387,
      path: "8463:4:0:4:12:12:17:20:22:23:22:28:34:33:34:34:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19",
    },
    // #400: оракул рахував довжину журналу після кроку `release rights`, тож
    // хвостове перечитування цього кроку не вважалося пізнішим читанням.
    {
      issue: 400,
      rights: true,
      seed: -1708729583,
      path: "9564:1:0:2:2:2:3:3:3:3:2:3:3:3:3:3:3:3:3:4:5:5:5:5:6:6:6",
    },
    // #465: `purge` пари з проходу знімка прав між осіданням завантаження й
    // кінцем його польоту перезапускав уже записане завантаження.
    {
      issue: 465,
      rights: true,
      seed: -494771294,
      path: "3269:5:0:1:5:10:10:11:11:11:17:17:23:25:29:30:30:30:34:34:23:24:23:37:46:56:61:69:77:75:76:80:80:83:96:100:103:103:105:33:49:15:9:65:74:69:63:62:62:64:64:59:58:58:59:59:59:59:59:59:59:59:59:59:59:59:59:59:59",
    },
    // #496: наступник, поставлений `purge` у паузі повтору, не є читанням,
    // що мусить початися на найближчому осіданні, — він чекає кінця паузи.
    {
      issue: 496,
      o2: true,
      seed: 1263082341,
      path: "163:3:1:3:10:11:13:13",
    },
    // #604: надгробок знову відкритої пари витіснено, старше читання писало її рядок.
    {
      issue: 604,
      rights: true,
      signals: true,
      seed: 1619492535,
      path: "12:5:4:12:13:13:14:14:19:23:23:28:30:29:29:29:36:49:51:51:26:26:27:26:26:27:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26",
    },
    // #646: відповідь частини stale-client об'єкта не є доставкою для оракула.
    {
      issue: 646,
      rights: true,
      seed: 1425462532,
      path: "115:4:3:10:13:14:13:13:13:13:13:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11",
    },
  ])(
    "replays the counterexample of #$issue (seed $seed)",
    async ({
      seed,
      path,
      rights = false,
      signals = false,
      o2 = false,
      reach,
    }) => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      o3Skipped.clear()
      o3Judged.clear()
      await fc.assert(property([], true, rights, signals), {
        seed,
        path,
        endOnFailure: true,
        ...interruptWithin(BUDGET_MS),
      })
      // Прогін із вимогами: без оціненого стану спокою О2 порожній.
      if (o2) assertEvaluated(runState.o2Checks, `replay of seed ${seed}`)
      // Реплей О3: фаза судила вигляди й справді дійшла до свого стану: вигляд
      // у ньому оцінено без винятку (рядки 20 і 22 §5.14), а не пропущено.
      if (reach !== undefined) {
        assertO3Evaluated(runState.o3Checks, `replay of seed ${seed}`)
        expect(
          o3Judged.get(reach) ?? 0,
          `${reach} was never judged`
        ).toBeGreaterThan(0)
      }
    },
    BUDGET_MS
  )

  // Винятки оракула розміщення, яких закріплені сиди профілів не досягають
  // (§5.6 рядки 7, 12/17 і 13; Р-796-5): реплеї прогонів сиду
  // `TIME_BUDGET_SEED`, де старий код їх справді показав. Спрацювання тут —
  // доказ, що кожен виняток живий на старому коді, хоч закріплені сиди до
  // нього не доходять; сам тест бюджету часу оракула розміщення не має
  // (`judge = false`).
  it.each([
    { row: "7", path: "111" },
    { row: "12/17", path: "150" },
    { row: "13", path: "297" },
  ])(
    "the old code needs the placement exception of row $row (§5.6)",
    async ({ row, path }) => {
      resetPlacementCounters()
      runState.pinnedRandom = true
      try {
        await fc.assert(property(), {
          seed: 20261127,
          path,
          numRuns: 1,
          endOnFailure: true,
          ...interruptWithin(BUDGET_MS),
        })
      } finally {
        runState.pinnedRandom = false
      }
      expect(
        placementCounters.exceptions[row] ?? 0,
        `the exception of row ${row} never fired`
      ).toBeGreaterThan(0)
    },
    BUDGET_MS
  )

  // Пошук `CORE_MODEL_SEED=random` (B0 #796, задача 3): чужа зміна поля
  // сортування дійшла до `full` 5 сторінкою завантаження вигляду 6, який
  // крок `churn` підписав, відпустив і звільнив у тому самому кроці. Це
  // читання іншого вигляду (рядок 4 §5.6); реєстр звільненої підмножини вже
  // не знав, і оракул розміщення не впізнавав доставки.
  it("judges a read of a view released by `churn` as a read of another view (row 4, seed -1329336161)", async () => {
    resetPlacementCounters()
    await fc.assert(property(), {
      seed: -1329336161,
      path: "29:4:1:5:14:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5",
      endOnFailure: true,
      ...interruptWithin(BUDGET_MS),
    })
    expect(
      placementCounters.exceptions["4"] ?? 0,
      "the exception of row 4 never fired"
    ).toBeGreaterThan(0)
  })

  // #114: вигляд із `needsRefresh` від механізму свіжості стає видимим
  // після межі відкинутих — перехід у видимість не читає (§6.2).
  it("replays a view marked unconfirmed that becomes visible after the discard limit (#114)", async () => {
    const steps: readonly Step[] = [
      { t: "closeInFlight" },
      { t: "hide", org: false, k: 0 },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "churn", v: 1, scroll: false },
      { t: "race", group: 0, settle: "later" },
      { t: "answer", pick: 7, how: "unavailable", at: 0 },
      { t: "replay", pick: 0 },
      { t: "return", minAge: 1000 },
      { t: "unsub", v: 0, release: false },
      { t: "sub", v: 0 },
      { t: "run", pick: 0, how: "unavailable", at: 0 },
      { t: "act", k: 0, act: "retry" },
      { t: "closeInFlight" },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "run", pick: 0, how: "ok", at: 0 },
    ]
    await runModel(steps, true, "scroll", [], true, true, true)
  }, 120_000)

  // #114: строк такту настав рівно в мить кроку `return`: такт читає
  // вигляд, старший за свою межу `0,9 × I`, хоч і молодший за межу кроку.
  it("replays the tick due at the moment of a return step (#114)", async () => {
    const steps: readonly Step[] = [
      { t: "sub", v: 1 },
      { t: "sub", v: 2 },
      { t: "run", pick: 1, how: "conflict", at: 1 },
      { t: "answer", pick: 5, how: "stale", at: 1 },
      { t: "markViews", v: 7, one: false, needs: true, news: false },
      { t: "delete", k: 1 },
      { t: "unsub", v: 0, release: true },
      { t: "hide", org: true, k: 4 },
      { t: "answer", pick: 2, how: "stale", at: 6 },
      { t: "update", k: 4, lazy: false, base: 1 },
      { t: "sub", v: 2 },
      { t: "answer", pick: 5, how: "stale", at: 4 },
      { t: "edit", k: 3, title: 0 },
      { t: "hideSection", state: "held", then: "none", evict: true },
      { t: "churn", v: 12, scroll: true },
      { t: "purgeScope", org: true, scope: 1 },
      { t: "answer", pick: 7, how: "stale", at: 1 },
      { t: "update", k: 3, lazy: true, base: 2 },
      { t: "answer", pick: 4, how: "missing", at: 6 },
      { t: "answer", pick: 6, how: "stale", at: 6 },
      { t: "due" },
      { t: "purgeKey", org: false, k: 2 },
      { t: "answer", pick: 5, how: "missing", at: 0 },
      { t: "act", k: 0, act: "retry" },
      { t: "rehydrate" },
      { t: "answer", pick: 2, how: "forbidden", at: 1 },
      { t: "move", k: 2 },
      { t: "unsub", v: 10, release: true },
      { t: "run", pick: 2, how: "ok", at: 0 },
      { t: "resume" },
      { t: "answer", pick: 4, how: "ok", at: 2 },
      { t: "epoch", which: 0 },
      { t: "time", ms: 1000 },
      { t: "answer", pick: 2, how: "stale", at: 3 },
      { t: "return", minAge: 5000 },
      { t: "update", k: 0, lazy: false, base: 1 },
      { t: "purgeScope", org: false, scope: 0 },
      { t: "page", w: 0, dir: "before" },
      { t: "return", minAge: 1000 },
      { t: "purgeKey", org: true, k: 4 },
      { t: "answer", pick: 0, how: "forbidden", at: 5 },
      { t: "answer", pick: 3, how: "forbidden", at: 6 },
      { t: "hide", org: false, k: 2 },
      { t: "rehydrate" },
      { t: "answer", pick: 3, how: "ok", at: 6 },
      { t: "sub", v: 5 },
      { t: "answer", pick: 4, how: "stale", at: 5 },
      { t: "purgeKey", org: false, k: 0 },
      { t: "purgeScope", org: true, scope: 1 },
      { t: "page", w: 0, dir: "before" },
      { t: "unsub", v: 0, release: true },
      { t: "purgeKey", org: false, k: 3 },
      { t: "run", pick: 2, how: "ok", at: 1 },
    ]
    await runModel(steps, false, "full")
  }, 120_000)

  // #114: відповідь читання ключа за сигналом із `row_ver` попереду сервера,
  // що стартувала до purge пари каналом (`chanAuth`), прийшла, коли вигляди
  // знову тримають рядок: ні позначки мінімальної версії, ні дочитування
  // після purge. Зменшений контрприклад — кроками, а не насінням: шлях
  // fast-check зсувається з кожною зміною довільних кроків.
  it("replays the min-version answer that started before a pair purge (#114)", async () => {
    const steps: readonly Step[] = [
      { t: "run", pick: 2, how: "conflict", at: 1 },
      {
        t: "signal",
        org: true,
        k: 3,
        op: "update",
        ch: 0,
        ver: 2,
        change: false,
      },
      { t: "answer", pick: 2, how: "stale", at: 6 },
      { t: "answer", pick: 1, how: "missing", at: 2 },
      { t: "return", minAge: 5000 },
      { t: "refresh", v: 4, showNew: true },
      { t: "refresh", v: 6, showNew: true },
      { t: "return", minAge: 1000 },
      {
        t: "signal",
        org: false,
        k: 4,
        op: "update",
        ch: 0,
        ver: 1,
        change: false,
      },
      { t: "time", ms: 1000 },
      { t: "rights", what: "lose", object: 0, scope: 1 },
      { t: "move", k: 1 },
      {
        t: "signal",
        org: false,
        k: 4,
        op: "update",
        ch: 1,
        ver: 1,
        change: false,
      },
      { t: "rehydrate" },
      { t: "answer", pick: 7, how: "stale", at: 3 },
      { t: "gap", k: 1, remove: false },
      { t: "unsub", v: 10, release: false },
      { t: "run", pick: 1, how: "ok", at: 0 },
      { t: "version" },
      { t: "chanAuth", ch: 3 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "purgeScope", org: true, scope: 1 },
      { t: "rights", what: "regain", object: 2, scope: 0 },
      { t: "answer", pick: 4, how: "stale", at: 0 },
      { t: "update", k: 1, lazy: true, base: 0 },
      { t: "update", k: 1, lazy: false, base: 2 },
      { t: "refresh", v: 9, showNew: false },
      { t: "churn", v: 0, scroll: false },
      { t: "refresh", v: 4, showNew: false },
      { t: "chanAuth", ch: 1 },
      { t: "rights", what: "hold", object: 0, scope: 1 },
      { t: "answer", pick: 1, how: "ok", at: 5 },
      { t: "answer", pick: 6, how: "stale", at: 1 },
      { t: "answer", pick: 2, how: "missing", at: 0 },
      { t: "markViews", v: 10, one: false, needs: true, news: false },
      { t: "answer", pick: 3, how: "ok", at: 6 },
      {
        t: "signal",
        org: true,
        k: 3,
        op: "delete",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "run", pick: 0, how: "ok", at: 1 },
      {
        t: "signal",
        org: true,
        k: 4,
        op: "garbage",
        ch: 0,
        ver: 0,
        change: true,
      },
      { t: "rights", what: "lose", object: 0, scope: 1 },
      { t: "sub", v: 4 },
      { t: "churn", v: 12, scroll: true },
      { t: "onMutation", pick: 3, what: "remove" },
      { t: "answer", pick: 0, how: "unavailable", at: 3 },
      { t: "page", w: 1, dir: "before" },
      { t: "answer", pick: 7, how: "missing", at: 2 },
      { t: "hide", org: true, k: 4 },
      { t: "purgeScope", org: true, scope: 0 },
    ]
    await runModel(steps, true, "burial", [], true, true, true)
  }, 120_000)
})

// Дефекти такту планувальника: їхній самотест мусить мати такт із читанням.
const SCHEDULER_DEFECTS: readonly DefectFlag[] = [
  "scheduler-fires-hidden",
  "scheduler-no-pause",
  "scheduler-no-reschedule",
  "scheduler-reads-unavailable",
]

// Дефекти, чий шлях — читання з межею свіжості: інваріанти планувальника
// (межа збіжності) в їхньому самотесті вимкнено, щоб перевірка власного
// шляху спрацьовувала першою, а не ловилась ними.
const WITHOUT_SCHEDULER_CHECKS: readonly DefectFlag[] = ["min-age-all-young"]

const DEFECTS: readonly DefectFlag[] = [
  "no-token-check",
  "version-decrease",
  "no-tombstone",
  "no-horizon-tombstones",
  "no-horizon-seen",
  "removed-by-older-read",
  "purge-by-values",
  "purge-keeps-flights",
  "reread-changes-layout",
  "row-without-owner",
  "removed-keeps-sections",
  "revision-survives-row",
  "purge-keeps-views",
  "purge-marks-unrelated-views",
  "repeated-remove-keeps-epoch",
  "absent-row-ignored",
  "unbounded-seen",
  "system-reread-via-load",
  "hide-lifted-by-older-read",
  "section-ignores-hide",
  "recheck-needs-listeners",
  "page-without-generation",
  "window-copies-values",
  "predict-before-answer",
  "settle-separate-commit",
  "write-back-lifts-hidden",
  "answer-after-cancel",
  "hidden-values-in-snapshot",
  "hydrate-without-revalidate",
  "stale-mark-lifts",
  "min-age-ignored",
  "min-age-ignored-sections",
  "min-age-all-young",
  "late-hydrated-not-reread",
  "hydrated-row-not-reread",
  "marker-lifts-newer-mark",
  "scheduler-fires-hidden",
  "scheduler-timer-per-object",
  "scheduler-no-pause",
  "scheduler-no-reschedule",
  "revalidate-no-tail",
  "scheduler-reads-unavailable",
  "pause-drops-trailing",
  "discard-no-retry",
  "read-bypasses-gate",
  "read-bypasses-gate-testing",
]

// Какою перевіркою дефект ловиться, коли це важливо: нові перевірки
// (збіжність, межі пам'яті, `purge` картки, ТЧ у сховищі) не мають бути
// затулені старішими.
const CAUGHT_BY: Partial<Record<DefectFlag, RegExp>> = {
  "removed-keeps-sections": /section lines stored for a removed owner/,
  // Та сама перевірка `checkPurged` для картки й ТЧ: насіння після зміни
  // генератора (крок епохи) знаходить ТЧ.
  "purge-keeps-views": /(card|section) of purged/,
  "purge-marks-unrelated-views": /purged without a purge of its key/,
  "absent-row-ignored": /^o3: view \d+ past its bound/,
  "unbounded-seen": /seen \d+ > \d+/,
  "system-reread-via-load": /composition/,
  "hide-lifted-by-older-read": /after hide without a later read/,
  "section-ignores-hide": /not re-read after hide/,
  "recheck-needs-listeners": /not re-read after hide/,
  // Запис: кожен дефект — своєю перевіркою.
  // Колонка залежить від порядку кроків насіння: збирач пакета зсуває читання
  // на такт, і перший підтверджений рядок зі значенням мутації буває `title`
  // (`u<n>`) чи лінива `notes` (`w<n>`).
  "predict-before-answer": /\.(title = u|notes = w)\d+, server at/,
  "settle-separate-commit": /the run row shown with its mutation pending/,
  "write-back-lifts-hidden": /after hide without a later read/,
  "answer-after-cancel": /a cancelled attempt settled with a row/,
  // Перегідратація: знімок і звірка.
  "hidden-values-in-snapshot": /snapshot: a hidden slot carries values/,
  "hydrate-without-revalidate": /after hydrate: view \d+ .*(server|hidden)/,
  // Липка позначка: збіг `kernelHash` її не знімає.
  "stale-mark-lifts": /not isStale/,
  // Повернення: межа свіжості виглядів.
  "min-age-ignored": /a view younger than the limit (got a read|was re-read)/,
  "min-age-ignored-sections": /a view younger than the limit was re-read/,
  "min-age-all-young": /^o3: view \d+ past its bound/,
  // Пізня підписка гідрованого вигляду (§6.6): рядок знімка без читання.
  "late-hydrated-not-reread": /after hydrate: view \d+ .*(server|hidden)/,
  // Довіра — факт рядка: картка над рядком непідписаного гідрованого списку.
  "hydrated-row-not-reread": /after hydrate: card over a hydration-only row/,
  // Маркер читання, що почалось до `hide`, не знімає його позначки.
  "marker-lifts-newer-mark": /a marker of a read older than the hide/,
  // Планувальник свіжості: кожен дефект — своєю перевіркою.
  // О4: такт на прихованій вкладці шле запит у вікні спокою раніше за наявну
  // перевірку планувальника (вона лишається запасною).
  "scheduler-fires-hidden": /a read in the idle window/,
  "scheduler-timer-per-object": /scheduler timers \d+ > 1/,
  // Збійне перше завантаження (рядок 18) без паузи не має строку: його
  // ловить межа О3, а не перевірка планувальника.
  "scheduler-no-pause":
    /inside its failure pause|not re-read within its failure pause|o3: view \d+ past its bound/,
  "scheduler-no-reschedule": /scheduler has no timer on a visible tab/,
  "revalidate-no-tail": /left no tail pass/,
  // Своє повідомлення: шлюз під прапорцем відкриває лише коди планувальника
  // (R1–R3), тож читання приймача за межею тут не червоніє (рішення
  // архітекторки 25.11).
  "scheduler-reads-unavailable":
    /a read started by the scheduler after the discard limit/,
  // Наступник, поставлений `purge` у паузі повтору (#496), без старту після
  // кінця паузи: вигляд лишається в `loading` — О3. Борг «строк» О2 доводить
  // його unit (`o2.test.ts`): на тому самому кроці О3 судить раніше.
  "pause-drops-trailing": /^o3: view \d+ past its bound/,
  // Відкинуте за епохою завантаження без повтору лишає вигляд у `loading`: О3.
  // Межу О2 (читання не пізніше кінця паузи повтору) доводить її самотест: у
  // прогоні модель читає вигляд іншим шляхом (такт), і борг О2 закривається ним.
  "discard-no-retry": /^o3: view \d+ past its bound/,
  // Читання повз шлюз (мутація «читання повз шлюз», ядро даних «Діагностика й
  // оракули»): політ шляху K3 підроблено, події в нього немає, тож частин
  // запиту журналу більше за події (запит без жодної події, чи пакет з іншими
  // частинами) — лише О1.
  "read-bypasses-gate": /^end: O1: request \d+: \d+ parts, (no|\d+) events/,
  // Той самий дефект з польотом тестового входу: запис у реєстрі є, шлюзу сесії
  // немає — події немає, лише О1.
  "read-bypasses-gate-testing":
    /^end: O1: request \d+: \d+ parts, (no|\d+) events/,
  // Знімок прав: кожен дефект — своїм шляхом. Без бар'єра читання
  // пари, що стартувало до знімка, пише її рядок уже після нього (`race`).
  "rights-no-barrier": /written past the rights barrier/,
  // Рядки пари, збережені до першого знімка, прохід лишає.
  "rights-first-no-pass": /kept by the rights pass \(first snapshot\)/,
  // Рядки пари, яку забороняв і попередній знімок, прохід заміни лишає.
  "rights-pass-by-diff": /kept by the rights pass \(replacement\)/,
  // Прохід прибирає й дозволену пару об'єкта: склад чи `purged` картки.
  "rights-pass-purges-allowed":
    /the rights pass removed .* of an allowed pair|purged by the rights pass of an allowed pair/,
  // Приймач: сигнал пари, яку `purge` зняв, — читання без сигналу.
  "receiver-purge-keeps-batch": /a signal read without a signal/,
  // Приймач після межі відкинутих: читання за сигналом без шансу.
  "receiver-reads-unavailable":
    /a read started by the receiver after the discard limit/,
  // О2, половина (б): сторінка знімає вимогу, якої доводить лише читання всього вигляду.
  "page-drops-requirement": /composition-unconfirmed disappeared with no proof/,
  // О3: без читання хвилі вигляд лишається зі старим рядком до межі приєднання.
  "rejoin-wave-no-read": /^o3: view \d+ past its bound/,
}

// Насіння самотесту, коли насіння 1 не знаходить дефекту в межах `SELF_CHECK_RUNS`.
const SELF_CHECK_SEEDS: Partial<Record<DefectFlag, number>> = {
  // Контрприклад #496 (прогін 163 цього насіння).
  "pause-drops-trailing": 1263082341,
  // Вікно спокою О4 відкрите (вкладка прихована, нічого в польоті) раніше, ніж
  // наявна перевірка планувальника бачить такт.
  "scheduler-fires-hidden": 4,
}

// Явний контрприклад самотесту: мутацію знаходить лише вузька послідовність, яку
// випадковий пошук майже не складає. Вигляд-вікно прихований, хвиля приєднання
// ставить йому вимогу «склад не підтверджено» без польоту, сторінка осідає й
// не мусить її зняти (її знімає лише читання всього вигляду).
const SELF_CHECK_EXAMPLES: Partial<
  Record<DefectFlag, [Step[], boolean, Profile]>
> = {
  "page-drops-requirement": [
    [
      { t: "sub", v: 11 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "visible", v: 11, on: false },
      { t: "join", ch: 0, recovered: false },
      { t: "time", ms: 5000 },
      { t: "page", w: 0, dir: "after" },
      { t: "answer", pick: 0, how: "ok", at: 0 },
    ],
    false,
    "full",
  ],
}

// Насіння прогонів з сигналами, коли ним самотест не збігається з простим.
const SIGNAL_SELF_CHECK_SEEDS: Partial<Record<DefectFlag, number>> = {
  "scheduler-no-pause": 3,
  "scheduler-fires-hidden": 17,
}

// Насіння прогонів зі знімком прав, коли насіння 1 не знаходить дефекту.
// Порожня: оракул судить і схований збережений рядок забороненої пари, тож
// дефект проходу пар видно з насінням 1, хоч прохід звуження і ховає рядки, яких прохід пар не прибрав.
const RIGHTS_SELF_CHECK_SEEDS: Partial<Record<DefectFlag, number>> = {}

// Дефекти правила втрати доступу (П4-B §6.2, правило 4): їх ловлять прогони зі знімком прав.
const RIGHTS_DEFECTS: readonly DefectFlag[] = [
  "rights-no-barrier",
  "rights-first-no-pass",
  "rights-pass-by-diff",
  "rights-pass-purges-allowed",
]

// Дефекти приймача сигналів: їх ловлять прогони з сигналами.
const SIGNAL_DEFECTS: readonly DefectFlag[] = [
  "receiver-purge-keeps-batch",
  "receiver-reads-unavailable",
  "page-drops-requirement",
]

describe("core model self-check", () => {
  // О2 не порожній на прогонах самотестів: окремий короткий прогін може не мати
  // вимог, тож лічильник судить усі прогони дефектів разом.
  beforeAll(() => {
    runState.o2Checks = 0
    runState.o3Checks = 0
  })
  afterAll(() => {
    assertEvaluated(runState.o2Checks, "the defect self-check runs")
    assertO3Evaluated(runState.o3Checks, "the defect self-check runs")
  })

  it.each(DEFECTS)(
    "turns red with the defect %s",
    async (flag) => {
      runState.tickReads = 0
      // Стале насіння: самотест відтворюваний, а найдовший шлях до червоного
      // (дефект горизонту) займає кілька тисяч прогонів.
      const checks = !WITHOUT_SCHEDULER_CHECKS.includes(flag)
      const result = await fc.check(property([flag], checks), {
        numRuns: SELF_CHECK_RUNS,
        seed: SELF_CHECK_SEEDS[flag] ?? 1,
        // Достатньо знайти червоний прогін: ужимання контрприкладу лише
        // подовжує самотест.
        endOnFailure: true,
        ...interruptWithin(BUDGET_MS),
      })
      expect(result.failed, `${flag} not caught`).toBe(true)
      expect(result.errorInstance).toBeInstanceOf(ModelFailure)
      // Контроль: той самий контрприклад без дефекту проходить, тож червоний
      // — від дефекту, а не від помилки моделі.
      const [steps, preloaded, profile] = result.counterexample!
      await modelRun(runModel(steps, preloaded, profile, [], checks))
      const caughtBy = CAUGHT_BY[flag]
      if (caughtBy !== undefined)
        expect((result.errorInstance as Error).message).toMatch(caughtBy)
      // Прогони самотесту планувальника мали такти з читанням: інакше його
      // дефекти ловить не те, що вони ламають. Дефекти «таймер на кожне
      // планування» й «без хвоста» ловлять власні перевірки до будь-якого
      // такту: тиків у їхніх прогонах не вимагаємо.
      if (SCHEDULER_DEFECTS.includes(flag))
        expect(
          runState.tickReads,
          `${flag}: no tick with a read`
        ).toBeGreaterThan(0)
    },
    BUDGET_MS
  )

  it.each(RIGHTS_DEFECTS)(
    "turns red with the rights defect %s",
    async (flag) => {
      const result = await fc.check(property([flag], true, true), {
        numRuns: SELF_CHECK_RUNS,
        seed: RIGHTS_SELF_CHECK_SEEDS[flag] ?? 1,
        endOnFailure: true,
        ...interruptWithin(RIGHTS_BUDGET_MS),
      })
      expect(result.failed, `${flag} not caught`).toBe(true)
      expect(result.errorInstance).toBeInstanceOf(ModelFailure)
      // Контроль: той самий прогін без дефекту зелений.
      const [steps, preloaded, profile] = result.counterexample!
      await modelRun(runModel(steps, preloaded, profile, [], true, true))
      expect((result.errorInstance as Error).message).toMatch(CAUGHT_BY[flag]!)
    },
    RIGHTS_BUDGET_MS
  )

  // Перевірки моделі, які CAUGHT_BY прапорців перенаведено на О3 і О4: кожна
  // має свій явний контрприклад, щоб не лишитися без прапорця, що її червонить.
  it.each([
    {
      flag: "min-age-all-young" as const,
      checks: false,
      message: /a view older than the limit was not re-read/,
      steps: [
        { t: "sub", v: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "time", ms: 5000 },
        { t: "return", minAge: 1000 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ] as Step[],
    },
    {
      flag: "scheduler-fires-hidden" as const,
      checks: true,
      message: /a read started by the scheduler on a hidden tab/,
      // Запит без відповіді тримає вікно спокою О4 закритим: першою червоніє
      // наявна перевірка кроку.
      steps: [
        { t: "sub", v: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "suspend" },
        { t: "sub", v: 1 },
        { t: "time", ms: 5000 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ] as Step[],
    },
  ])(
    "keeps the check of $flag pinned by an explicit example",
    async ({ flag, checks, message, steps }) => {
      await expect(
        modelRun(runModel(steps, false, "full", [flag], checks))
      ).rejects.toThrow(message)
      // Контроль: без прапорця той самий прогін зелений.
      await modelRun(runModel(steps, false, "full", [], checks))
    }
  )

  // `retry-pause` — названий стан О3 лише доти, доки пауза скінченна: пауза, що
  // не кінчається в межах часу моделі, червонить О3, а не лишається умовою.
  it("turns O3 red when the retry pause of a discarded load never ends", async () => {
    const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
    const refresh: Step = { t: "refresh", v: 0, showNew: false }
    const steps: Step[] = [
      { t: "sub", v: 0 },
      answer,
      { t: "epoch", which: 1 },
      refresh,
      answer,
      { t: "epoch", which: 2 },
      refresh,
      answer,
      { t: "epoch", which: 1 },
      refresh,
      answer,
    ]
    await expect(
      modelRun(runModel(steps, false, "full", ["retry-sleeps-forever"], true))
    ).rejects.toThrow(/a retry pause did not end within the model time/)
    await modelRun(runModel(steps, false, "full", [], true))
  })

  // Межа стану `section-owner-hidden` (рядок 19 §5.14): ТЧ над схованим
  // власником. Без тримача шапки (крок -372539610) вона лишається станом; коли
  // ключовий вигляд власника з'являється, його читання знімає позначку, і ТЧ
  // сходиться; мутація «читання не знімає позначку» лишає її — О3 червоний.
  it("holds the section over a hidden owner to the bound once a header holder exists", async () => {
    const steps: Step[] = [
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "preload", v: 0, short: false },
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "answer", pick: 1, how: "ok", at: 0 },
      { t: "unsub", v: 0, release: false },
      { t: "answer", pick: 2, how: "missing", at: 1 },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "unsub", v: 0, release: false },
      { t: "update", k: 1, lazy: false, base: 0 },
      { t: "rights", what: "hold", object: 0, scope: 1 },
      { t: "sub", v: 1 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "move", k: 1 },
      { t: "answer", pick: 0, how: "missing", at: 1 },
      // Тримач шапки K1: вигляд ключів [K1, K2] з власним строком.
      { t: "sub", v: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
    ]
    await expect(
      modelRun(
        runModel(
          steps,
          false,
          "full",
          ["reads-keep-hidden-mark"],
          true,
          true,
          true
        )
      )
    ).rejects.toThrow(/^o3: view \d+ past its bound/)
    // Контроль: без дефекту той самий прогін зелений.
    await modelRun(runModel(steps, false, "full", [], true, true, true))
  })

  // О3 (ядро даних «Діагностика й оракули»): хвиля приєднання не читає. Профіль
  // з інтервалом набагато більшим за джитер: такт не підміняє хвилю, тож лише
  // хвиля виправляє рядок, який сервер змінив до приєднання.
  it(
    "turns red with the defect rejoin-wave-no-read (a long interval)",
    async () => {
      const flag = "rejoin-wave-no-read"
      // Контрприклад доводить саме хвилю: приєднання прийнято, сервер змінив
      // рядок до нього, і жодне інше читання об'єкта не стартувало між
      // приєднанням і межею О3. Інакше О3 червоний з іншої причини, і пошук іде далі.
      const provesWave = (): boolean => {
        const report = runState.o3Report
        if (report === undefined) return false
        const join = report.joins.find(
          (j) =>
            report.objects.includes(j.object) &&
            j.at + REJOIN_JITTER_MS === report.bound
        )
        return (
          join !== undefined &&
          report.server.some(
            (c) => report.objects.includes(c.object) && c.at <= join.at
          ) &&
          !report.reads.some(
            (r, n) =>
              n >= join.after! &&
              r.at <= report.bound &&
              r.object !== undefined &&
              report.objects.includes(r.object)
          )
        )
      }
      const run = (defects: readonly DefectFlag[]) =>
        fc.asyncProperty(
          fc.array(SIGNAL_STEP, { minLength: 10, maxLength: 80, size: "max" }),
          fc.boolean(),
          fc.constantFrom<Profile>("full", "scroll", "burial"),
          async (steps, preloaded, profile) => {
            runState.o3Report = undefined
            try {
              await modelRun(
                runModel(
                  steps,
                  preloaded,
                  profile,
                  defects,
                  true,
                  true,
                  true,
                  LONG_INTERVAL_MS
                )
              )
            } catch (error) {
              if (
                error instanceof ModelFailure &&
                CAUGHT_BY[flag]!.test(error.message) &&
                !provesWave()
              )
                return
              throw error
            }
          }
        )
      const result = await fc.check(run([flag]), {
        numRuns: SELF_CHECK_RUNS,
        seed: SELF_CHECK_SEEDS[flag] ?? 1,
        endOnFailure: true,
        ...interruptWithin(RIGHTS_BUDGET_MS),
      })
      expect(result.failed, `${flag} not caught`).toBe(true)
      expect(result.errorInstance).toBeInstanceOf(ModelFailure)
      expect((result.errorInstance as Error).message).toMatch(CAUGHT_BY[flag]!)
      // Контроль: той самий прогін без дефекту зелений.
      const [steps, preloaded, profile] = result.counterexample!
      await modelRun(
        runModel(
          steps,
          preloaded,
          profile,
          [],
          true,
          true,
          true,
          LONG_INTERVAL_MS
        )
      )
      // З дефектом він червоний саме хвилею.
      runState.o3Report = undefined
      await expect(
        modelRun(
          runModel(
            steps,
            preloaded,
            profile,
            [flag],
            true,
            true,
            true,
            LONG_INTERVAL_MS
          )
        )
      ).rejects.toBeInstanceOf(ModelFailure)
      expect(provesWave(), "the counterexample does not prove the wave").toBe(
        true
      )
    },
    RIGHTS_BUDGET_MS
  )

  // Дефекти планувальника — і в прогонах з сигналами: пропуск перечитувань
  // від сигналу не затуляє їх (бюджет приймача).
  it.each([...SIGNAL_DEFECTS, ...SCHEDULER_DEFECTS])(
    "turns red with signals and the defect %s",
    async (flag) => {
      runState.tickReads = 0
      const example = SELF_CHECK_EXAMPLES[flag]
      const result = await fc.check(property([flag], true, true, true), {
        numRuns: SELF_CHECK_RUNS,
        ...(example === undefined ? {} : { examples: [example] }),
        seed: SIGNAL_SELF_CHECK_SEEDS[flag] ?? SELF_CHECK_SEEDS[flag] ?? 1,
        endOnFailure: true,
        ...interruptWithin(RIGHTS_BUDGET_MS),
      })
      expect(result.failed, `${flag} not caught`).toBe(true)
      expect(result.errorInstance).toBeInstanceOf(ModelFailure)
      // Контроль: той самий прогін без дефекту зелений.
      const [steps, preloaded, profile] = result.counterexample!
      await modelRun(runModel(steps, preloaded, profile, [], true, true, true))
      expect((result.errorInstance as Error).message).toMatch(CAUGHT_BY[flag]!)
      if (SCHEDULER_DEFECTS.includes(flag))
        expect(
          runState.tickReads,
          `${flag}: no tick with a read`
        ).toBeGreaterThan(0)
    },
    RIGHTS_BUDGET_MS
  )
})
