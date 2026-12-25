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
import { resetWriteCounters, writeCounters } from "./journal-model"
import { assertEvaluated } from "./o2"
import { assertEvaluated as assertO3Evaluated } from "./o3"
import {
  SIGNAL_STEP,
  ModelFailure,
  type Profile,
  type Step,
  REVALIDATE_MS,
} from "./core-model-steps"
import {
  runState,
  LONG_INTERVAL_MS,
  runModel,
  SELF_CHECK_RUNS,
  property,
  BUDGET_MS,
  RIGHTS_BUDGET_MS,
} from "./core-model"
import { fixedRun } from "../../../../test/property-run"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
// Прогін, перерваний межею часу, закриває ядро й таймери ще в своєму тесті.
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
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
  "fate-ignored",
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
  "failure-repeats-at-once",
  "scheduler-timer-per-object",
  "scheduler-no-pause",
  "scheduler-no-reschedule",
  "revalidate-no-tail",
  "scheduler-reads-unavailable",
  "pause-drops-trailing",
  "discard-no-retry",
  "read-bypasses-gate",
  "read-bypasses-gate-testing",
  "rearrival-rewrites-place",
  "unknown-place-in-place",
  "load-places-without-values",
  "pair-change-keeps-place",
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
  // Доля запису: повтор над записом, що стоїть, — суддя долі, а не
  // ширша звірка стану відмови.
  "fate-ignored": /retry offered after an applied effect/,
  // Перегідратація: знімок і звірка.
  "hidden-values-in-snapshot": /snapshot: a hidden slot carries values/,
  "hydrate-without-revalidate": /after hydrate: view \d+ .*(server|hidden)/,
  // Липка позначка: збіг `kernelHash` її не знімає.
  "stale-mark-lifts": /not isStale/,
  // Розміщення: кожен дефект — оракулом розміщення, зайва ознака —
  // його зворотним боком.
  "rearrival-rewrites-place":
    /: placement: view \d+: \S+ placed by .*, no needsRefresh$/,
  "unknown-place-in-place":
    /: placement: (after hydrate: )?view \d+: \S+ place unknown \(.*\), no needsRefresh$/,
  "load-places-without-values":
    /: placement: view \d+: needsRefresh with every key in its place$/,
  "pair-change-keeps-place":
    /: placement: view \d+: \S+ place unknown \(moved to another pair\), no needsRefresh$/,
  // Повернення: межа свіжості виглядів.
  "min-age-ignored": /a view younger than the limit (got a read|was re-read)/,
  "min-age-ignored-sections": /a view younger than the limit was re-read/,
  "min-age-all-young": /^o3: view \d+ past its bound/,
  // Пізня підписка гідрованого вигляду (`client-data.md` «SSR-гідратація»): рядок знімка без читання.
  "late-hydrated-not-reread": /after hydrate: view \d+ .*(server|hidden)/,
  // Довіра — факт рядка: картка над рядком непідписаного гідрованого списку.
  "hydrated-row-not-reread": /after hydrate: card over a hydration-only row/,
  // Маркер читання, що почалось до `hide`, не знімає його позначки.
  "marker-lifts-newer-mark": /a marker of a read older than the hide/,
  // Планувальник свіжості: кожен дефект — своєю перевіркою.
  // О4: такт на прихованій вкладці шле запит у вікні спокою раніше за наявну
  // перевірку планувальника (вона лишається запасною).
  "scheduler-fires-hidden": /a read in the idle window/,
  "failure-repeats-at-once": /repeats follow one another on a hidden tab/,
  "scheduler-timer-per-object": /scheduler timers \d+ > 1/,
  // Збійне перше завантаження (рядок 18) без паузи не має строку: його
  // ловить межа О3, а не перевірка планувальника.
  "scheduler-no-pause":
    /inside its failure pause|not re-read within its failure pause|o3: view \d+ past its bound/,
  "scheduler-no-reschedule": /scheduler has no timer on a visible tab/,
  "revalidate-no-tail": /left no tail pass/,
  // Своє повідомлення: шлюз під прапорцем відкриває лише коди планувальника
  // (R1, R2), тож читання приймача за межею тут не червоніє (рішення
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
  // Перша відмова без відповіді — після запису (`at` ≠ 0): дефект видно
  // повтором над записом, що стоїть, раніше, ніж звіркою стану відмови без
  // запису (знайдено пошуком насіння 1–55).
  "fate-ignored": 39,
}

// Явні контрприклади самотесту: мутацію знаходить лише вузька послідовність, яку
// випадковий пошук майже не складає чи складає іншим шляхом.
const SELF_CHECK_EXAMPLES: Partial<
  Record<DefectFlag, [Step[], boolean, Profile]>
> = {
  // Вигляд-вікно прихований, хвиля приєднання ставить йому вимогу «склад не
  // підтверджено» без польоту, сторінка осідає й не мусить її зняти (її
  // знімає лише читання всього вигляду).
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
  // Вкладку приховано, явне перечитування висить: кожна межа часу читання осаджує
  // його збоєм, і повтор іде знову — двічі поспіль без жодної дії.
  "failure-repeats-at-once": [
    [
      { t: "sub", v: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "suspend" },
      { t: "revalidate", org: false, visibleOnly: false },
      ...Array.from({ length: 13 }, (): Step => ({ t: "time", ms: 5000 })),
    ],
    false,
    "full",
  ],
  // Перший рядок вікна дістав пізніший заголовок, і наступна сторінка приносить
  // його ще раз: місце лишається від першої.
  "rearrival-rewrites-place": [
    [
      { t: "sub", v: 11 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "edit", k: 0, title: 2 },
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
  "scheduler-no-reschedule": 2,
}

// Насіння прогонів зі знімком прав, коли насіння 1 не знаходить дефекту.
// Порожня: оракул судить і схований збережений рядок забороненої пари, тож
// дефект проходу пар видно з насінням 1, хоч прохід звуження і ховає рядки, яких прохід пар не прибрав.
const RIGHTS_SELF_CHECK_SEEDS: Partial<Record<DefectFlag, number>> = {}

// Дефекти правила втрати доступу (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»): їх ловлять прогони зі знімком прав.
// `rights-pass-by-diff` ловить мала модель вікна кореня (`rights-lift-model.test.ts`).
const RIGHTS_DEFECTS: readonly DefectFlag[] = [
  "rights-no-barrier",
  "rights-first-no-pass",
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
      const example = SELF_CHECK_EXAMPLES[flag]
      const result = await fc.check(property([flag], checks), {
        ...fixedRun(SELF_CHECK_SEEDS[flag] ?? 1, SELF_CHECK_RUNS),
        ...(example === undefined ? {} : { examples: [example] }),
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
        ...fixedRun(RIGHTS_SELF_CHECK_SEEDS[flag] ?? 1, SELF_CHECK_RUNS),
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

  // `fate-ignored` над відповіддю, що дійшла з `applied` (`internal` після
  // коміту): код не повторюваний, тож `retry` немає й під дефектом — ловить
  // суддя стану (`failed` замість `unknown`). Насіння 1 — перший такий прогін.
  it("turns red with fate-ignored over a delivered applied answer", async () => {
    const result = await fc.check(property(["fate-ignored"], true), {
      ...fixedRun(1, SELF_CHECK_RUNS),
      endOnFailure: true,
      ...interruptWithin(BUDGET_MS),
    })
    expect(result.failed).toBe(true)
    expect(result.errorInstance).toBeInstanceOf(ModelFailure)
    const message = (result.errorInstance as Error).message
    expect(message).toMatch(/"how":"internal".*mutation failed, model unknown/)
    // Контроль: той самий прогін без дефекту зелений.
    const [steps, preloaded, profile] = result.counterexample!
    await modelRun(runModel(steps, preloaded, profile, [], true))
  })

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

  // Межа стану `section-owner-hidden` (рядок 19 §5.14 спеки ядра): ТЧ над схованим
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
        ...fixedRun(SELF_CHECK_SEEDS[flag] ?? 1, SELF_CHECK_RUNS),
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

  // Повтор версійного шляху судить Ж2 за парою. Перший `run` — епохи A, сесія
  // читанням іншого ключа переходить у B, а перечитування відповідає в C, з
  // тим самим номером: випадкові кроки третьої епохи не дають, тож
  // послідовність явна.
  it.each<[DefectFlag, boolean]>([
    ["retry-keeps-pair", false],
    ["retry-keeps-pair", true],
    ["retry-left-epoch", false],
    ["retry-left-epoch", true],
  ])(
    "turns Ж2 red with the defect %s (beforeWrite: %s)",
    async (flag, beforeWrite) => {
      const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
      const answers = Array.from({ length: 4 }, () => answer)
      const run: Step = { t: "run", pick: 0, how: "ok", at: 0 }
      const steps: Step[] = [
        { t: "epoch", which: 1 },
        { t: "sub", v: 0 },
        ...answers,
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "epoch", which: 2 },
        { t: "sub", v: 3 },
        ...answers,
        { t: "epoch", which: 3 },
        run,
        ...answers,
        run,
      ]
      const over = (defects: readonly DefectFlag[]) =>
        modelRun(
          runModel(
            steps,
            false,
            "full",
            defects,
            true,
            true,
            true,
            REVALIDATE_MS,
            true,
            { beforeWrite }
          )
        )
      resetWriteCounters()
      await over([])
      // Контроль: повтор справді був, і без дефекту він зелений.
      expect(writeCounters.secondRuns).toBe(1)
      await expect(over([flag])).rejects.toThrow(
        /Ж2: the version path retried at \d+, off its re-read/
      )
    }
  )

  // Дефекти планувальника — і в прогонах з сигналами: пропуск перечитувань
  // від сигналу не затуляє їх (бюджет приймача).
  it.each([...SIGNAL_DEFECTS, ...SCHEDULER_DEFECTS])(
    "turns red with signals and the defect %s",
    async (flag) => {
      runState.tickReads = 0
      const example = SELF_CHECK_EXAMPLES[flag]
      const result = await fc.check(property([flag], true, true, true), {
        ...fixedRun(
          SIGNAL_SELF_CHECK_SEEDS[flag] ?? SELF_CHECK_SEEDS[flag] ?? 1,
          SELF_CHECK_RUNS
        ),
        ...(example === undefined ? {} : { examples: [example] }),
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
