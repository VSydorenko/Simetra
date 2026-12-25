import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals, type CoreSession } from "../core"
import type { DefectFlag } from "../defects"
import { mutationStatus } from "../mutation-status"
import type { ViewHandle } from "../types"
import type { ReadCollector } from "./oracles"
import {
  S,
  TASK,
  interruptWithin,
  modelRun,
  pinRandomness,
  settle,
  settleRuns,
} from "./core-support"
import { K, harness, holdReads, mounted, rowOf } from "./overlay-harness"
import { assertEvaluated } from "./o2"
import { assertEvaluated as assertO3Evaluated, o3Judged, o3Skipped } from "./o3"
import { resetWriteCounters, writeCounters } from "./journal-model"
import { DISCARD_PAUSE_MS } from "../session"
import {
  grewAtEdge,
  REVALIDATE_MS,
  SPECS,
  WIDE_FULL_LIMIT,
  type Profile,
  type Step,
} from "./core-model-steps"
import {
  runState,
  runModel,
  runModelOn,
  property,
  BUDGET_MS,
} from "./core-model"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  // Повтор без власного джитера не бере спільного: вада, видна лише за деяких
  // джитерів, лишилась би за ним непомітною.
  runState.pinnedRandom = false
  const unnamed = () => {
    throw new Error("the replay draws randomness and names no jitter")
  }
  vi.spyOn(Math, "random").mockImplementation(unnamed)
  vi.spyOn(crypto, "randomUUID").mockImplementation(unnamed)
})
// Прогін, перерваний межею часу, закриває ядро й таймери ще в своєму тесті.
afterEach(async () => {
  await settleRuns()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** The seed of the randomness of a run; `"own"` — the test replaces it itself. */
type Jitter = boolean | number | "own"
/** One replay on the jitter its own data names. */
const withJitter = async (jitter: Jitter, replay: () => Promise<unknown>) => {
  runState.pinnedRandom = jitter === "own" ? false : jitter
  try {
    await replay()
  } finally {
    runState.pinnedRandom = false
  }
}

// Фіксовані прогони знайдених контрприкладів: насіння й шлях fast-check
// відтворюють той самий прогін на будь-якій машині.
describe("core model regressions", () => {
  // О2 (сид 405904807, #1444): епоха версій перемкнулась, рядок тримав лише
  // вигляд без підписника, а видимий вигляд того самого об'єкта — інші ключі.
  // Суддя рахував його тримачем і чекав читання, якого ядро не винне.
  it("a row that only a hidden view holds waits for no read", async () => {
    const steps: Step[] = [
      { t: "epoch", which: 1 },
      { t: "preload", v: 6, short: false },
      { t: "preload", v: 7, short: false },
      { t: "visible", v: 5, on: false },
      { t: "answer", pick: 1, how: "missing", at: 1 },
      { t: "epoch", which: 2 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "time", ms: 5000 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
    ]
    await withJitter(1, () =>
      modelRun(runModel(steps, true, "full", [], true, true))
    )
  })

  // Ж3 (сид 408809974, #1448): повторна відповідь «рядка немає» стерла чергу
  // `removed` ключа, і стерту відмову тим самим кроком покрила новіша позначка.
  // У журналі ядра сліду не лишилось, і модель вважала відмову загубленою.
  it("a refusal erased and covered in one step by a repeated answer «no row»", async () => {
    const steps: Step[] = [
      { t: "onMutation", pick: 0, what: "remove" },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "mark", k: 0, mark: true, base: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
      { t: "write", k: 1, lazy: false, base: 0, based: true, same: false },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "join", ch: 0, recovered: false },
      { t: "mark", k: 1, mark: false, base: 0 },
      { t: "run", pick: 1, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
    ]
    await withJitter(1, () =>
      modelRun(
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
    )
  })

  // О2 (сид 1473111459, #1477): `refresh()` вікна прибрав із нього рядок, якого на
  // сервері немає, і тримачем лишився невидимий розділ. Суддя вважав вікно
  // тримачем кожного рядка об'єкта.
  it("a row that left the window waits for no read of the window", async () => {
    const steps: Step[] = [
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "sub", v: 11 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "visible", v: 4, on: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "epoch", which: 2 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "write", k: 0, lazy: true, base: 0, based: true, same: false },
      { t: "mark", k: 0, mark: true, base: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "refresh", v: 11, showNew: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "race", group: 0, settle: "now" },
      { t: "race", group: 0, settle: "now" },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "churn", v: 0, scroll: true },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
    ]
    await withJitter(1473111459, () =>
      modelRun(
        runModel(
          steps,
          false,
          "full",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          true,
          { beforeWrite: false }
        )
      )
    )
  })

  // Ж3 (сид 437562864, #1475): відповідь «рядка немає» прийшла на застарілий
  // об'єкт, і ядро її не застосувало. Суддя взяв її за доказ стирання черги.
  it("an answer «no row» of a stale object erases no queue", async () => {
    const steps: Step[] = [
      { t: "write", k: 0, lazy: true, base: 0, based: true, same: false },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "mark", k: 0, mark: true, base: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "mark", k: 0, mark: false, base: 0 },
      { t: "stale", org: false },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "sub", v: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "time", ms: 500 },
      { t: "suspend" },
      { t: "hide", org: false, k: 0 },
      { t: "hide", org: false, k: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "page", w: 0, dir: "after" },
    ]
    await withJitter(437562864, () =>
      modelRun(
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
    )
  })

  // Ж3 (сид 681384269, #1353): те саме за межею відкинутих відповідей сесії.
  it("an answer «no row» past the discard bound erases no queue", async () => {
    const steps: Step[] = [
      { t: "onMutation", pick: 0, what: "remove" },
      { t: "time", ms: 5000 },
      { t: "closeInFlight" },
      { t: "write", k: 1, lazy: false, base: 0, based: true, same: false },
      { t: "gap", k: 1, remove: true },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "connAuth", final: false },
      { t: "sub", v: 0 },
      { t: "follow", pick: 3 },
      { t: "slow", v: 0 },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "follow", pick: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "epoch", which: 0 },
      { t: "transport", ch: 0 },
    ]
    await withJitter(681384269, () =>
      modelRun(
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
    )
  })

  // О3 (сид 1038970541, #1483): база вернулась до чинної епохи, а перечитування
  // чекає кінця паузи після відкинутих. Суддя знав паузу лише завантаження.
  it("a view in the pause after discarded re-reads is judged when the pause ends", async () => {
    const steps: Step[] = [
      { t: "epoch", which: 1 },
      { t: "sub", v: 11 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "epoch", which: 2 },
      { t: "hideSection", state: "mounted", then: "none", evict: true },
      { t: "unsub", v: 4, release: false },
      { t: "answer", pick: 0, how: "missing", at: 2 },
      { t: "epoch", which: 1 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "onMutation", pick: 0, what: "remove" },
      { t: "unsub", v: 0, release: true },
      { t: "refresh", v: 0, showNew: false },
      { t: "move", k: 0 },
      { t: "answer", pick: 1, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "disconnect", channel: 0, join: false },
      { t: "churn", v: 0, scroll: false },
      { t: "purgeScope", org: false, scope: 0 },
      { t: "purgeKey", org: false, k: 0 },
      { t: "hideSection", state: "held", then: "none", evict: true },
      { t: "act", k: 0, act: "retry" },
    ]
    await withJitter(1038970541, () =>
      modelRun(
        runModel(
          steps,
          false,
          "scroll",
          [],
          true,
          false,
          false,
          REVALIDATE_MS,
          true
        )
      )
    )
  })

  // О2 (сид 1391551301, #1487): підписник розділу пішов раніше за строк, і ядро
  // строку вже не веде. Суддя чекав читання для вигляду, якого ніхто не бачить.
  it("a view its subscriber left before the deadline owes a read on the return only", async () => {
    const steps: Step[] = [
      { t: "sub", v: 4 },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "hideSection", state: "held", then: "none", evict: false },
      { t: "time", ms: 500 },
      { t: "version" },
      { t: "lines", qty: 0 },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "onMutation", pick: 0, what: "edit" },
      { t: "purgeKey", org: false, k: 0 },
      { t: "churn", v: 0, scroll: false },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "sub", v: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
    ]
    await withJitter(1391551301, () =>
      modelRun(runModel(steps, true, "scroll"))
    )
    const back: Step[] = [
      { t: "sub", v: 4 },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "hideSection", state: "held", then: "none", evict: false },
      { t: "time", ms: 500 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "sub", v: 4 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      // Без читання після повернення межа правила спокою тут спливає.
      { t: "time", ms: 5000 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
    ]
    await withJitter(1391551301, () => modelRun(runModel(back, true, "scroll")))
  })

  // Планувальник (сиди 1637095554 і 1150051401, #1371): крок часу перейшов межу
  // часу читання, політ осів, і за ним пішло те, що чекало: повтор після `purge`
  // чи хвіст явного `revalidate`. Суддя приписував ці читання планувальнику.
  it("a repeat after a flight timed out on a hidden tab is not a read of the scheduler", async () => {
    const steps: Step[] = [
      { t: "hide", org: false, k: 0 },
      { t: "churn", v: 0, scroll: true },
      { t: "churn", v: 0, scroll: true },
      { t: "suspend" },
      { t: "purgeKey", org: false, k: 0 },
      { t: "time", ms: 5000 },
      { t: "time", ms: 5000 },
    ]
    await withJitter(1637095554, () => modelRun(runModel(steps, true, "full")))
  })

  it("a tail after a flight timed out on a hidden tab is not a read of the scheduler", async () => {
    const steps: Step[] = [
      { t: "race", group: 0, settle: "now" },
      { t: "time", ms: 5000 },
      { t: "suspend" },
      { t: "churn", v: 0, scroll: true },
      { t: "churn", v: 0, scroll: true },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "update", k: 0, lazy: false, base: 0 },
      { t: "unsub", v: 0, release: false },
      { t: "time", ms: 500 },
      { t: "time", ms: 5000 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "race", group: 0, settle: "now" },
      { t: "answer", pick: 0, how: "missing", at: 0 },
    ]
    await withJitter(1150051401, () =>
      modelRun(runModel(steps, true, "full", [], true, true))
    )
  })

  it("holders of hidden values re-read after a flight timed out on a hidden tab are not reads of the scheduler", async () => {
    // Сид 748179930, широкі вигляди: політ, що осів, пустив читання R10.
    const steps: Step[] = [
      { t: "slow", v: 0 },
      { t: "churn", v: 0, scroll: true },
      { t: "rights", what: "narrow", object: 0, scope: 0 },
      { t: "suspend" },
      { t: "time", ms: 5000 },
      { t: "onMutation", pick: 0, what: "edit" },
      { t: "sub", v: 15 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "edit", k: 0, title: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "refresh", v: 0, showNew: false },
      { t: "churn", v: 0, scroll: true },
      { t: "time", ms: 5000 },
    ]
    await withJitter(748179930, () =>
      modelRun(
        runModel(
          steps,
          false,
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
    )
  })

  // Ж3 й І-поле (сид 489014929, #1442): рядок зник, і стерту відмову покрила
  // новіша правка. `run` іншого ключа прийшов у тому самому кроці, і обидва
  // судді звіряли журнал раніше, ніж датували стирання.
  it("a refusal erased and covered in the step of a run of another key is not lost", async () => {
    const steps: Step[] = [
      { t: "mark", k: 2, mark: false, base: 0 },
      { t: "sub", v: 1 },
      { t: "run", pick: 0, how: "conflict", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
      { t: "write", k: 1, lazy: false, base: 0, based: true, same: false },
      { t: "follow", pick: 0 },
      { t: "time", ms: 5000 },
      { t: "access", which: 2 },
      { t: "move", k: 0 },
      { t: "page", w: 2, dir: "after" },
      { t: "answer", pick: 0, how: "ok", at: 0 },
    ]
    await withJitter(489014929, () =>
      modelRun(
        runModel(
          steps,
          false,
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
    )
  })

  // О2 (сид 618982177, #1437): перше читання вікна збійнуло, власне створення
  // лягло в нього, і успіх сторінки зробив вигляд готовим без базового
  // читання: далі його не читав уже ніхто.
  it("a page does not make ready a window whose first read failed", async () => {
    const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
    const steps: Step[] = [
      { t: "sub", v: 12 },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "ownFirst", scope: 0 },
      { t: "page", w: 1, dir: "after" },
      { t: "sub", v: 15 },
      ...Array.from({ length: 4 }, () => answer),
      { t: "edit", k: 0, title: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      ...Array.from({ length: 7 }, () => answer),
      { t: "join", ch: 0, recovered: false },
    ]
    await withJitter(618982177, () =>
      modelRun(
        runModel(
          steps,
          false,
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
    )
  })

  // О2 (сид 655916405, #1397): епоха версій змінилась, і рядок нової епохи має
  // меншу версію, ніж чекала вимога старої. Заміна вимоги й відповідь припали
  // на одне вікно судді, і він порівнював версії різних епох.
  it("a minimal version of the left version epoch goes with a row of the new one", async () => {
    const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
    const steps: Step[] = [
      { t: "markStale", k: 0, plus: 1 },
      { t: "epoch", which: 2 },
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "sub", v: 14 },
      ...Array.from({ length: 4 }, () => answer),
      { t: "sortEdit", org: true, k: 0, value: 0 },
      { t: "revalidate", org: true, visibleOnly: false },
      ...Array.from({ length: 6 }, () => answer),
    ]
    await withJitter(655916405, () =>
      modelRun(
        runModel(
          steps,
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
    )
  })

  // О2 (сид 1758453570, #1424): хвиля приєднання спрацювала, коли вигляд ТЧ був
  // `purged`. Складу він не мав і вимоги не дістав, а відкрито його вже після.
  it("a rejoin wave owes nothing to a view purged when it fired", async () => {
    const steps: Step[] = [
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "sub", v: 3 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "purgeKey", org: false, k: 0 },
      { t: "rights", what: "lose", object: 2, scope: 1 },
      { t: "disconnect", channel: 0, join: true },
      { t: "rights", what: "lose", object: 0, scope: 1 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "churn", v: 0, scroll: false },
      { t: "rights", what: "regain", object: 0, scope: 1 },
      { t: "hideSection", state: "flight", then: "none", evict: false },
      { t: "answer", pick: 2, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
    ]
    await withJitter(1758453570, () =>
      modelRun(
        runModel(steps, false, "full", [], true, true, true, REVALIDATE_MS)
      )
    )
  })

  // О2 (сид 469694644, #1431): сторінка вікна без рядка власника знімала вимогу
  // «ціль відстала від шапки» ТЧ, бо вікно тримає ключ власника.
  it("a page without the header keeps the header requirement of a section", async () => {
    const steps: Step[] = [
      { t: "sub", v: 11 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "hideSection", state: "held", then: "none", evict: false },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "page", w: 0, dir: "after" },
      { t: "answer", pick: 0, how: "missing", at: 0 },
    ]
    await withJitter(469694644, () =>
      modelRun(
        runModel(steps, false, "full", [], true, false, false, REVALIDATE_MS)
      )
    )
  })

  // Ж4 (сид 1208104117, #1427): перечитування ключа стояло в черзі обмежувача за
  // читаннями прокрутки. Крок спинявся, не відповівши на всі свої читання, і
  // модель бачила вільний слот, якого черга ще не взяла: ключ здавався вільним.
  it("a re-read queued behind the reads of a scroll holds the key by the model", async () => {
    const steps: Step[] = [
      { t: "race", group: 5, settle: "now" },
      { t: "hide", org: false, k: 0 },
      { t: "unsub", v: 0, release: true },
      { t: "answer", pick: 1, how: "missing", at: 0 },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "mark", k: 0, mark: true, base: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "churn", v: 0, scroll: true },
      { t: "answer", pick: 2, how: "ok", at: 0 },
      { t: "churn", v: 0, scroll: true },
      { t: "update", k: 1, lazy: false, base: 0 },
      { t: "suspend" },
      { t: "mark", k: 1, mark: false, base: 0 },
      { t: "churn", v: 0, scroll: true },
    ]
    resetWriteCounters()
    await withJitter(1208104117, () =>
      modelRun(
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
    )
    expect(
      writeCounters.rereads.wait.pending,
      "no mutation waited for a re-read"
    ).toBeGreaterThan(0)
  })

  // Ж4 (сид 1724621578, #1347): межа часу двох записів минула одним ходом.
  // Перечитування ключа стало в журнал читань раніше, ніж модель почула
  // осідання, тож вона вважала зайнятий ним ключ вільним.
  it("the re-read after the deadline of a write holds the key by the model", async () => {
    const steps: Step[] = [
      { t: "own", high: false, scope: 0, again: false },
      { t: "churn", v: 0, scroll: false },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "time", ms: 5000 },
      { t: "follow", pick: 0 },
      { t: "purgeScope", org: false, scope: 0 },
      { t: "return", minAge: 1000 },
      { t: "ownFirst", scope: 0 },
      { t: "sub", v: 0 },
      { t: "overwrite", pick: 0 },
    ]
    resetWriteCounters()
    await withJitter(1724621578, () =>
      modelRun(
        runModel(
          steps,
          false,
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
    )
    expect(writeCounters.pastDeadline).toBe(2)
  })

  // Ж4 (сид 1090719234, #1347): межа часу двох записів минула разом, тож
  // перечитування обох ключів пішли одним запитом. Готова частина одного ключа
  // ще не відповідь: ядро чекає всього запиту, а модель вважала ключ вільним.
  it("a re-read sharing its request with another key holds its key until the whole answer", async () => {
    const steps: Step[] = [
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "update", k: 2, lazy: false, base: 0 },
      { t: "mark", k: 1, mark: false, base: 0 },
      { t: "run", pick: 0, how: "forbidden", at: 0 },
      { t: "preload", v: 0, short: false },
      { t: "sub", v: 0 },
      { t: "markViews", v: 0, one: false, needs: false, news: false },
      { t: "sub", v: 0 },
      { t: "follow", pick: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "sub", v: 0 },
      { t: "time", ms: 5000 },
      { t: "mark", k: 0, mark: false, base: 0 },
    ]
    resetWriteCounters()
    await withJitter(1090719234, () =>
      modelRun(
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
    )
    expect(writeCounters.pastDeadline).toBe(2)
  })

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
    await withJitter(1, () =>
      modelRun(
        runModel(
          steps,
          true,
          "full",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          true,
          {
            beforeWrite: false,
          }
        )
      )
    )
  })

  // Сиди 126 і 297914996 профілю запису: базу «відновлено» в іншій епосі, і
  // чесна правка повторюється з тим самим номером версії в епосі
  // перечитаного рядка. Ж2 судив лише номер і бачив повтор «не новішим».
  it.each([
    {
      jitter: 1,
      seed: 126,
      preloaded: false,
      steps: [
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "follow", pick: 0 },
        { t: "suspend" },
        { t: "hideSection", state: "mounted", then: "none", evict: false },
        { t: "follow", pick: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "epoch", which: 2 },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "onMutation", pick: 0, what: "remove" },
        { t: "churn", v: 0, scroll: false },
      ],
    },
    {
      jitter: 1,
      seed: 297914996,
      preloaded: true,
      steps: [
        { t: "epoch", which: 2 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "unsub", v: 0, release: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "return", minAge: 1000 },
        { t: "edit", k: 0, title: 0 },
        { t: "suspend" },
        { t: "sub", v: 0 },
        { t: "ahead", pick: 0, own: false },
      ],
    },
  ] satisfies {
    jitter: number
    seed: number
    preloaded: boolean
    steps: Step[]
  }[])(
    "an honest retry with an equal number in the epoch of the re-read row (seed $seed)",
    async ({ jitter, steps, preloaded }) => {
      resetWriteCounters()
      await withJitter(jitter, () =>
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
            { beforeWrite: false }
          )
        )
      )
      expect(writeCounters.secondRuns).toBeGreaterThan(0)
    }
  )

  // Сид 487681958 випадкової властивості запису: перший `run` відмовлено за
  // версією, перечитування повтору каже «рядка немає» і тим самим `commit`
  // стирає обидві новіші правки поля. Замінити першу вже нікому.
  describe("a version refusal whose re-read finds no row, two newer edits waiting (seed 487681958)", () => {
    it.each([false, true])(
      "the model agrees with the core (judged %s)",
      async (judged) => {
        const steps: Step[] = [
          { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
          { t: "ahead", pick: 0, own: false },
          { t: "follow", pick: 0 },
          { t: "follow", pick: 0 },
          { t: "answer", pick: 0, how: "missing", at: 0 },
        ]
        await withJitter(1, () =>
          modelRun(
            runModel(
              steps,
              true,
              "full",
              [],
              true,
              true,
              true,
              REVALIDATE_MS,
              judged,
              { beforeWrite: false }
            )
          )
        )
      }
    )

    // Наслідок ядра — літерал, а не слово моделі.
    it("the core keeps the first as conflict and drops the newer ones", async () => {
      const h = harness(undefined, { beforeWrite: [TASK] })
      const { card, version } = await mounted(h)
      h.fake.edit(TASK, K, { notes: "theirs" })
      holdReads(h.fake)
      const edit = (value: string) =>
        h.core.update(
          TASK,
          K,
          { title: value },
          { expectedVersion: version, baseValues: { title: "t1" } }
        )
      const calls = [edit("b"), edit("c"), edit("d")]
      const states = () => calls.map((m) => mutationStatus(m).state)
      await settle()
      expect(h.port.runs).toBe(1)
      expect(states()).toEqual(["pending", "queued", "queued"])
      h.fake.setVisibleScopes([])
      h.fake.hold = undefined
      h.fake.deliverAll()
      await settle()
      expect(states()).toEqual(["conflict", "dropped", "dropped"])
      expect(await calls[0]!.settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict", reason: "version" },
      })
      for (const m of calls.slice(1))
        expect(await m.settled).toMatchObject({
          ok: false,
          error: { code: "data.mutation-erased" },
        })
      expect(rowOf(card)).toMatchObject({
        state: "removed",
        mutation: { id: calls[0]!.id, state: "conflict" },
      })
      expect(h.port.runs).toBe(1)
      expect(h.fake.row(TASK, K)!.values.title).toBe("t1")
    })
  })

  // Спрямований прогін (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»):
  // відмова `unknown` ключа чекає користувача, поки наступник черги з базою,
  // переданою відмовленою правкою того самого поля, осідає `ok` із
  // заголовком, якого фільтр вигляду 6 не приймає. Рядок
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
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "follow", pick: 0 },
      { t: "run", pick: 0, how: "busy", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "act", k: 0, act: "dismiss" },
    ]
    resetWriteCounters()
    await withJitter(1, () =>
      modelRun(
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
    )
    expect(writeCounters.ownLeft, "no own row left by the filter").toBe(1)
  })

  // `client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»: сид
  // 1865787599 випадкової властивості запису. Наступник черги
  // ключа (`follow`, `cancelAhead` над відмовою, яку скасовано) пише
  // заголовок, якого фільтр вигляду 6 не приймає; по спорожнінні черги
  // рядок виходить зі складу — дія користувача, а не порушення стабільності.
  it.each([
    {
      jitter: 1,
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
  ] satisfies {
    jitter: number
    seed: number
    steps: Step[]
    preloaded: boolean
  }[])(
    "the own write rejected by the filter leaves view 6 once its key queue is empty (seed $seed)",
    async ({ jitter, steps, preloaded }) => {
      resetWriteCounters()
      await withJitter(jitter, () =>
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
            false,
            { beforeWrite: false }
          )
        )
      )
      expect(writeCounters.ownLeft, "no own row left by the filter").toBe(1)
    }
  )

  // Сид 607855367: наступник черги (`follow`) звіряє базу перечитуванням ключа,
  // а перший знімок прав ховає пару рядка, доки воно летить. Рядка, старшого за
  // поховання, суд журналу не віддає (спека вердикту §6.3 «Рядок журналу», §8):
  // `run` не йде, правка чекає `retry`, тож у вигляді лишається значення сервера.
  it("a successor whose base re-read met a buried pair settles failed and leaves the server row in view 6 (seed 607855367)", async () => {
    const steps: Step[] = [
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
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "busy", at: 0 },
      { t: "own", scope: 0, high: false },
      { t: "access", which: 0 },
    ]
    resetWriteCounters()
    const settled: unknown[] = []
    let left: ReturnType<ViewHandle["getSnapshot"]> | undefined
    let scope: string | null | undefined
    let allowed: readonly (string | null)[] | undefined
    let close = () => {}
    const observed = (core: CoreSession, reads: ReadCollector) => {
      const { view, update } = core
      let filtered: ViewHandle | undefined
      vi.spyOn(core, "view").mockImplementation((spec) => {
        const handle = view(spec)
        if (spec === SPECS[6]) filtered = handle
        return handle
      })
      vi.spyOn(core, "update").mockImplementation((...call) => {
        const made = update(...call)
        void made.settled.then((result) => settled.push(result))
        return made
      })
      // Після останнього кроку й зливу, до закриття ядра.
      close = () => {
        left = filtered?.getSnapshot()
        scope = coreInternals(core).objects.get(TASK)!.rows.get(K)?.scope
        allowed = core
          .rights()
          ?.snapshot.rights.filter(
            (r) => r.object === "task" && r.action === "read"
          )
          .map((r) => r.scope)
        reads.stop()
        core.close("disposed")
      }
    }
    // `runModelOn` сам випадковості не закріплює.
    const restore = pinRandomness(1)
    try {
      await modelRun(
        runModelOn(
          steps,
          false,
          "full",
          [],
          true,
          true,
          true,
          false,
          { beforeWrite: false },
          observed
        ).finally(() => close())
      )
    } finally {
      restore()
    }
    expect(settled).toMatchObject([
      { ok: false, error: { code: "command.busy" } },
      { ok: false, error: { reason: "base-unread", fate: "not_applied" } },
    ])
    expect(writeCounters.ownLeft).toBe(0)
    expect(left?.rows.find(({ key }) => key === K)).toMatchObject({
      state: "failed",
      values: { title: "t1" },
      mutation: { state: "failed", retry: expect.any(Function) },
    })
    // Значення — з пари, яку дозволяє чинний знімок.
    expect(scope).toBe(S)
    expect(allowed).toContain(scope)
  })

  // Чужий запис між двома командами й позначкою: «до» першої — версія
  // викликача, тож друга й позначка беруть її «після»; чужий запис лишає
  // цю версію, і сервер відмовляє обом.
  it("a foreign change behind the first command leaves the version of the calls after it", async () => {
    resetWriteCounters()
    const steps: Step[] = [
      { t: "sub", v: 2 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "update", k: 0, lazy: true, base: 0 },
      { t: "mark", k: 0, mark: true, base: 0 },
      { t: "mark", k: 0, mark: true, base: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "edit", k: 0, title: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "run", pick: 0, how: "ok", at: 0 },
    ]
    await withJitter(1, () =>
      modelRun(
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
    )
    expect(writeCounters.versionMoved, "a run at another version").toBe(2)
  })
  // Позаду власного `update`, що осів `ok` на ключі, який
  // права звузили (рядок відповіді не записано), наступник шляху версії
  // слав версію викликача й діставав `conflict` між своїми правками (`client-write.md`
  // «Черга ключа запису й доказ бази»).
  it("a version-path successor sends the version the server answered for its own predecessor", async () => {
    resetWriteCounters()
    const steps: Step[] = [
      { t: "update", k: 3, lazy: false, base: 0 },
      { t: "mark", k: 3, mark: true, base: 0 },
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
    await withJitter(1, () =>
      modelRun(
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
    )
    expect(writeCounters.versionMoved, "a run at another version").toBe(1)
  })
  // Сид 1387297005 випадкової властивості запису,
  // мінімізовано: перший власний запис черги (`markDeletion`) отримав
  // відповідь `run` над рядком без видимих значень (крок 3 сховав його). Показаний
  // знову, рядок судять за значеннями розміщення, а не за власним записом.
  // Заголовок `a7` — чужа правка, яку принесло читання за ключем.
  it("judges a row by its place when the first own write of the queue found it hidden (seed 1387297005)", async () => {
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
    await withJitter(1, () =>
      modelRun(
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
    )
  })
  // `markDeletion` викликано над показаним рядком, але до відповіді його
  // `run` читання сховало рядок (`missing`): судять його так само за місцем.
  it("judges a row by its place when it was shown at the call but hidden at the run answer", async () => {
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
    await withJitter(1, () =>
      modelRun(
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
    await withJitter(1, () =>
      modelRun(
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
    )
  })
  // Ключ від викликача (#1246): над неосілою спробою — помилка викликача, після
  // відмови новий `create` заступає її. `at` 1 — сервер записав, а відповідь
  // загубилась: повтор дістає `exists`, а рядок один.
  it.each([
    ["wrote nothing", 0],
    ["wrote the row", 1],
  ])(
    "creates again with the key of a create whose lost answer %s",
    async (_, at) => {
      const again: Step = { t: "own", scope: 0, high: false, again: true }
      const steps: Step[] = [
        { t: "sub", v: 11 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "own", scope: 0, high: false },
        again,
        { t: "run", pick: 0, how: "unavailable", at },
        again,
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
      ]
      resetWriteCounters()
      await withJitter(1, () =>
        modelRun(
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
      )
      expect(writeCounters).toMatchObject({ createBusy: 1, createdAgain: 1 })
    }
  )

  // `run` власного `create` летить, об'єкт стає `stale-client`, відповідь `ok` кладе
  // новий рядок першим у живе вікно. Позначка ховає значення всіх рядків
  // об'єкта (ядро даних «Звірка сумісності й контракт сесії»), тож і цей рядок
  // — схований слот без значень. Факт розміщення модель бере з відповіді `run`
  // фейка й складу вигляду (схований слот — один раз першим), а `settled.rows`
  // судить окремо: значень схованого рядка він не несе.
  it("hides the values of a row an own create placed after stale-client", async () => {
    const steps: Step[] = [
      { t: "sub", v: 11 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "own", scope: 0, high: false },
      { t: "stale", org: false },
    ]
    await withJitter(1, () =>
      modelRun(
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
    await withJitter(1, () =>
      modelRun(runModel(steps, true, "burial", [], true, true, false))
    )
  })

  // Вада видна не за кожного джитера перемикання епохи (`Math.random`), тож
  // прогін іде 40 разів, щоразу з іншим: модель не мусить розходитися з ядром,
  // коли пауза повтору стоїть у `sync()` поруч із строком об'єкта.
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
      await withJitter(i + 1, () =>
        modelRun(runModel(steps, false, "scroll", [], true, false, false))
      )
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
    await withJitter(1, () =>
      modelRun(runModel(steps, true, "scroll", [], true, true, true))
    )
  })

  // Без хвоста `{ time 5000 }, answer`: після нескінченного штучного циклу
  // відкидань вимога рядка `version-epoch-switched` переживає обмежений виняток
  // (родина рядка 19 §5.14 спеки ядра, SK-4) — див. #361. Це випадок списку, не виняток.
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
    // Лише пізній джитер лишає паузу сама-одна: з раннім такт читає вигляд раніше,
    // і пауза без причини `retry` у `sync()` непомітна.
    await withJitter(36, () =>
      modelRun(runModel(steps, false, "full", [], true, false, false))
    )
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
    await withJitter(1, () =>
      modelRun(runModel(steps, false, "full", [], true, true, true))
    )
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
    await withJitter(1, () =>
      modelRun(runModel(steps, false, "burial", [], true, true, false))
    )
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
    await withJitter(1, () =>
      modelRun(runModel(steps, true, "full", [], true, true, true))
    )
  })

  it.each([
    // #312: явний `revalidate` над виглядом у польоті після `unavailable`/`resume`.
    {
      jitter: 1,
      issue: 312,
      seed: -568825302,
      path: "884:11:11:14:15:17:21:21:21:24:23:23:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13:13",
    },
    // #114: write-back результату `run`, що стартував до знову відкритої
    // пари, коли її надгробок витіснено (горизонт кошика пари).
    {
      jitter: 1,
      issue: 114,
      rights: true,
      seed: -1706902252,
      path: "5727:5:10:14:14:18:22:27:29:29:33:42:38:21:40:44:43:44:48:47:48:49:17:47:48:42:26:35:34:34:31:31:31:31:31:31:31:31:31:31:31:31:31:32:32:32:32:32:32",
    },
    {
      jitter: 1,
      issue: 114,
      rights: true,
      seed: -1180098105,
      path: "3643:2:6:16:16:16:16:19:3:14:22:22:25:28:15:28:27:28:32:33:34:33:34:37:39:42:41:25:35:37:40:42:42:34:38:36:34:35:35:37:37:39:41:40:41:41:41:41:41:40:38:37",
    },
    // #114: рядки ТЧ старшої версії власника за новішою шапкою, що переїхала
    // в дозволений скоуп.
    {
      jitter: 1,
      issue: 114,
      rights: true,
      seed: 843533137,
      path: "9974:2:2:8:2:3:5:5:14:14:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10",
    },
    // #114: рядки ТЧ читання, старшого за знову відкриту пару, коли її
    // надгробок витіснено, а шапку в сховищі записало новіше читання.
    {
      jitter: 1,
      issue: 114,
      rights: true,
      seed: 206032993,
      path: "7554:3:2:5:5:9:10:12:17:19:21:20:21:33:27:26:31:32:32:32:42:44:45:52:58:55:61:59:59:58:59:59:64:22:7:11:1:0:16:10:8:19:19:21:21:16:16:21:13:12:13:13:13:13:13:13:13:13:13:13",
    },
    // #114: мутація, яку ядро осіло відповіддю іншого запиту того самого
    // такту до зміни користувача, — не «осідання після закриття».
    {
      jitter: 1,
      issue: 114,
      rights: true,
      seed: 1736980771,
      path: "2032:4:1:11:11:11:16:17:23:23:28:29:29:35:35:43:43:47:42:47:49:49:54:60:61:61:61:65:48:49:54:41:61:66:65:65:69:57:62:62:64:60:61:61:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38",
    },
    // #114: рядки ТЧ без відомого скоупу, що прослизнули з репліки, яка
    // відстає в правах, прибирає й заміна, де об'єкт нічого не втратив.
    {
      jitter: 1,
      issue: 114,
      rights: true,
      seed: 1407422309,
      path: "9302:4:1:9:11:14:18:22:24:27:29:36:43:43:46:47:51:51:14:14:14:29:18:16:24:29:28:28:31:31:27:27:27:27:27:29:28:28:28:29:28:29:29:29:29:29",
    },
    // #114: такт і хвиля приєднання займають обмежувач читань перед
    // збіжністю, і частина `rights` збіжності не доходить до сервера.
    {
      jitter: 1,
      issue: 114,
      signals: true,
      seed: 929198240,
      path: "4036:7:7:11:12:22:25:24:29:31:35:35:26:6:30:35:26:24:24:26:25:31:32:32:35:36:47:46:54:37:31:50:51:56:56:60:64:68:22:3:28:35:35:36:33:30:29:28:29:29:33:33:33:33:33:33:35:36:28:34:38:38",
    },
    // #114: відповідь читання за ключем, старша за завантаження `full`, лягла
    // після нього (розбіжне «рядка немає», П15): відхилений рядок відповіді
    // завантаження не лишає складу без нього після збіжності.
    {
      jitter: 1,
      issue: 114,
      signals: true,
      seed: 1071874945,
      path: "1376:4:0:8:12:13:15:17:22:20:22:23:24:21:19:21:21:22:22:2:5:5:17:17:17:17:17:17:18:19:19:19:19:23:23:24",
    },
    // #114: сторінка, що стартувала до вимоги пачки сигналів, не повторюється
    // за чужою вимогою (`client-data.md` «Ціль і вимога»: сторінка підтверджує лише себе) — інакше
    // повтор заміняє сторінку й змінює склад без дії користувача.
    {
      jitter: 1,
      issue: 114,
      signals: true,
      seed: -518023336,
      path: "9307:4:1:4:11:8:19:20:5:3:16:11:14:16:11:19:19:19:11:11:9:9:8:8:8:17:8:9:8:9:11:8:11:12:11:8:10:10",
    },
    // #114: вимога складу, що лишилась на прихованій вкладці, сильніша за
    // вік — `resume()` читає вигляд і молодшим за `resumeMinIntervalMs`.
    {
      jitter: 1,
      issue: 114,
      signals: true,
      seed: -1610915587,
      path: "7505:2:3:5:5:22:14:3:5:9:9:11:10:13:12:12:13:19:18:18:18:18:7:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:8:9",
    },
    // #374: сторінка вікна лягла в `settleRights` того самого кроку, що й purge
    // пари, — сума двох дозволених причин для правила стабільності.
    {
      jitter: 1,
      issue: 374,
      rights: true,
      seed: 364721987,
      path: "9750:3:0:4:11:13:18:21:24:24:29:29:31:36:4:3:34:34:38:38:38:42:45:45:48:50:49:49:49:44:44:44:44:44:44:44:44:44:45:3:44:45:45:45:45:45:45:45:45:45:45:45:45:45:45:45",
    },
    // #374: відповідь мінімальної версії до purge, коли надгробки ключа й
    // пари витіснено: приймач мусить судити за горизонтом, як сховища.
    {
      jitter: 1,
      issue: 374,
      signals: true,
      seed: -543971651,
      path: "8357:4:7:18:18:24:27:28:28:28:40:42:36:35:35:39:41:41:42:41:23:29:2:23:25:21:21:21:21:21:21:21:21:21:21:21:21:21:21:21",
    },
    // О2: вигляд, знищений `purge` пари, зберігає вимогу без умови (умова
    // «purged»), і збій першого завантаження — стан, а не дефект.
    {
      jitter: 1,
      issue: "O2 purged view",
      o2: true,
      rights: true,
      signals: true,
      seed: -93404445,
      path: "997:7:3:15:5:11:17:27:16:10:20:10:18:17:21:11:63:11:16:17:36:17:45:56:33:25:30:35:61:47:55:47:46:53:69:53:52:51:53:32:31:47:30:37:21:20:20:22:21:20:20:20:20:20:20:20:20:20:20:20:20:26:20:22:20:21:20:20",
    },
    {
      jitter: 1,
      issue: "O2 min-version row",
      o2: true,
      seed: 2025024491,
      path: "2007:4:2:11:14:18:20:20:20:26:26:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:10:11",
    },
    {
      jitter: 1,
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
      jitter: 1,
      issue: "O2 deadline left sync()",
      o2: true,
      seed: -1703697790,
      path: "9992:4:4:12:12:13:13:16:4:6:10:14:14:21:21:24:13:18:18:18:26:28:16:17:21:22:22:22:24:27:33",
    },
    // О3: ТЧ, чий власник `removed`, і шапку читає лише перечитування шапки.
    {
      jitter: 1,
      issue: "O3 section over a removed owner",
      reach: "section-owner-removed" as const,
      seed: -1579167006,
      path: "37:2:3:5:13:13:21:30:23:22:22:24:29:29:39:38:42:45:43:44:46:48:27:25:25:25:25:25:9:12:2:13:4:7:11:11:11:12:12:12:12:14:13:13:13:12:12:12:12:12",
    },
    // Вигляд, чию паузу повтору модель брала за політ, хоча повтору вже не було:
    // паузу тепер дає строк із причиною `retry` у `sync()`.
    {
      jitter: 1,
      issue: "return rereads a view after a discarded load",
      seed: -565918531,
      path: "1556:2:3:5:15:16:14:13:13:14:14:14:18:18:12",
    },
    {
      jitter: 1,
      issue: "return rereads a view after a discarded load (rights)",
      rights: true,
      seed: -1716810821,
      path: "4910:3:1:0:3:6:12:12:16:17:18:21:26:3:8:13:13:14:20:24:24:24:14",
    },
    {
      jitter: 1,
      issue: "return rereads a view after a discarded load (signals)",
      signals: true,
      seed: 681021836,
      path: "6052:3:2:1:7:9:14:14:16:16:16:22:22:22:26:27:27:30:31:32:32:32:16",
    },
    // О4: черга M6 несе причину `mount` підписки (дія на прихованій вкладці):
    // це не читання вкладки у спокої.
    {
      jitter: 1,
      issue: "O4 queued mount on a hidden tab",
      rights: true,
      seed: -404532396,
      path: "1072:4:0:4:10:15:10:11:36:19:42:81:11:17:48:31:39:35:16:41:52:45:72:13:19:20:20:25:32:39:37:42:41:19:66:31:35:34:63:32:32:35:37:41:35:42:34:34:42:45:45:45:45:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38:38",
    },
    // CI 45595370220: пауза retry поруч зі строком об'єкта. Вада видна лише за
    // деяких джитерів, 36 — один із них.
    {
      jitter: 36,
      issue: "pause beside an object timer",
      seed: -998057425,
      path: "5432:3:0:0:1:8:10:11:11:17:21:21:19:26:27:26:36:37:40:26:30:44:40:39:38:38:40:49:58:64:47:45:60:54:43:54:37:56:37:48:62:50:61:42:51",
    },
    // CI 45595370220: строк рядка зник у мить строку разом із тримачем.
    {
      jitter: 1,
      issue: "row deadline left with its holder",
      o2: true,
      signals: true,
      seed: 1459187033,
      path: "2387:6:2:12:12:12:17:9:13:13:13:22:22:27:29:28:28:34:35:35:38:18:5:32:31:31:31:33:38:39:39:39:44:45:45:50:53:56:58:58:63:63:63:67:68:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39:39",
    },
    // О3: вигляд у довгій паузі повтору відкинутого читання (рядок 18 стану retry).
    {
      jitter: 1,
      issue: "O3 view in a retry pause",
      seed: 958004524,
      path: "1210:2:2:5:15:15:18:7:9:9:10:14:14:16:20:23:23:26:33:32:31:37:3:17:3:31:29:27:26:26:26:26:26:26:27:27:27:27:27:28:28:29:29:30",
    },
    // Пауза повтору — те саме завантаження користувача в польоті: без неї модель
    // губила його номер, і складу, що ріс після повтору, ніхто не виправдовував.
    {
      jitter: 1,
      issue: "user load across a retry pause",
      seed: -997846743,
      path: "6453:1:1:0:8:10:11:13:15:15:17:17:17:19:19:19:20:20:20:20:20:20:20:20:20:21:21:21:21:21:21",
    },
    {
      jitter: 1,
      issue: "O2 purged row returns",
      o2: true,
      seed: 968292387,
      path: "8463:4:0:4:12:12:17:20:22:23:22:28:34:33:34:34:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19:19",
    },
    // #400: оракул рахував довжину журналу після кроку `release rights`, тож
    // хвостове перечитування цього кроку не вважалося пізнішим читанням.
    {
      jitter: 1,
      issue: 400,
      rights: true,
      seed: -1708729583,
      path: "9564:1:0:2:2:2:3:3:3:3:2:3:3:3:3:3:3:3:3:4:5:5:5:5:6:6:6",
    },
    // #465: `purge` пари з проходу знімка прав між осіданням завантаження й
    // кінцем його польоту перезапускав уже записане завантаження.
    {
      jitter: 1,
      issue: 465,
      rights: true,
      seed: -494771294,
      path: "3269:5:0:1:5:10:10:11:11:11:17:17:23:25:29:30:30:30:34:34:23:24:23:37:46:56:61:69:77:75:76:80:80:83:96:100:103:103:105:33:49:15:9:65:74:69:63:62:62:64:64:59:58:58:59:59:59:59:59:59:59:59:59:59:59:59:59:59:59",
    },
    // #496: наступник, поставлений `purge` у паузі повтору, не є читанням,
    // що мусить початися на найближчому осіданні, — він чекає кінця паузи.
    {
      jitter: 1,
      issue: 496,
      o2: true,
      seed: 1263082341,
      path: "163:3:1:3:10:11:13:13",
    },
    // #604: надгробок знову відкритої пари витіснено, старше читання писало її рядок.
    {
      jitter: 1,
      issue: 604,
      rights: true,
      signals: true,
      seed: 1619492535,
      path: "12:5:4:12:13:13:14:14:19:23:23:28:30:29:29:29:36:49:51:51:26:26:27:26:26:27:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26:26",
    },
    // #646: відповідь частини stale-client об'єкта не є доставкою для оракула.
    {
      jitter: 1,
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
      jitter,
      reach,
    }) => {
      runState.o2Checks = 0
      runState.o3Checks = 0
      o3Skipped.clear()
      o3Judged.clear()
      await withJitter(jitter, () =>
        fc.assert(property([], true, rights, signals), {
          seed,
          path,
          endOnFailure: true,
          ...interruptWithin(BUDGET_MS),
        })
      )
      // Прогін із вимогами: без оціненого стану спокою О2 порожній.
      if (o2) assertEvaluated(runState.o2Checks, `replay of seed ${seed}`)
      // Реплей О3: фаза судила вигляди й справді дійшла до свого стану: вигляд
      // у ньому оцінено без винятку (рядки 20 і 22 §5.14 спеки ядра), а не пропущено.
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

  // Пошук `CORE_MODEL_SEED=random`: чужа зміна поля
  // сортування дійшла до `full` 5 сторінкою завантаження вигляду 6, який
  // крок `churn` підписав, відпустив і звільнив у тому самому кроці. Це
  // читання іншого вигляду (рядок 4 §5.6 спеки #792).
  it("judges a read of a view released by `churn` as a read of another view (row 4, seed -1329336161)", async () => {
    await withJitter(1, () =>
      fc.assert(property(), {
        seed: -1329336161,
        path: "29:4:1:5:14:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5:5",
        endOnFailure: true,
        ...interruptWithin(BUDGET_MS),
      })
    )
  })

  // #114: вигляд із `needsRefresh` від механізму свіжості стає видимим
  // після межі відкинутих — перехід у видимість не читає (`client-data.md` «Сховища, власність рядка й версія», «Епоха версій»).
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
    await withJitter(1, () =>
      runModel(steps, true, "scroll", [], true, true, true)
    )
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
    await withJitter(1, () => runModel(steps, false, "full"))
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
    await withJitter(1, () =>
      runModel(steps, true, "burial", [], true, true, true)
    )
  }, 120_000)

  // #1008: ознаки, якої ядро не винне, модель не вимагає: правку стерто до
  // відповіді `run` або рядок сховано в мить суду. Кроки — стиснуті
  // контрприклади; джитер 35 — як у випадковій властивості запису.
  it.each([
    {
      jitter: 35,
      why: "a write erased before its `run` answer, view 11",
      seed: 1282580125,
      steps: [
        { t: "update", k: 2, lazy: false, base: 0 },
        { t: "rights", what: "regain", object: 0, scope: 0 },
        { t: "preload", v: 0, short: false },
        { t: "race", group: 0, settle: "now" },
        { t: "unsub", v: 0, release: false },
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "sub", v: 11 },
        { t: "overwrite", pick: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "sub", v: 0 },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
      ],
      preloaded: true,
      profile: "burial",
    },
    {
      jitter: 35,
      why: "a write erased before its `run` answer, view 5",
      seed: 52053892,
      steps: [
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "purgeScope", org: false, scope: 0 },
        { t: "overwrite", pick: 0 },
        { t: "ownFirst", scope: 0 },
        { t: "transport", ch: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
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
        { t: "slow", v: 0 },
        { t: "replay", pick: 0 },
        { t: "ahead", pick: 0, own: false },
        { t: "join", ch: 0, recovered: false },
      ],
      preloaded: false,
      profile: "full",
    },
    {
      jitter: 35,
      why: "a row hidden by a stale client when its judge comes, view 5",
      seed: 101,
      steps: [
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 2, mark: false, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "unavailable", at: 0 },
        { t: "stale", org: false },
        { t: "ahead", pick: 0, own: false },
        { t: "act", k: 2, act: "dismiss" },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "purgeScope", org: false, scope: 0 },
        { t: "purgeKey", org: false, k: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
      preloaded: true,
      profile: "full",
    },
  ] satisfies {
    jitter: number
    why: string
    seed: number
    steps: Step[]
    preloaded: boolean
    profile: Profile
  }[])(
    "demands no needsRefresh the core does not owe: $why (seed $seed)",
    async ({ jitter, steps, preloaded, profile }) => {
      await withJitter(jitter, () =>
        modelRun(
          runModel(
            steps,
            preloaded,
            profile,
            [],
            true,
            true,
            true,
            REVALIDATE_MS,
            true,
            { beforeWrite: false }
          )
        )
      )
    }
  )

  // Рядок складу зі зміненим полем сортування приходить у вигляд ще раз —
  // догортанням, читанням за ключем чи власним записом, — а місця не міняє:
  // ознаку мусить дати кожен шлях запису.
  it.each([
    {
      why: "a scrolled page brings a changed row again, view 15 (#798)",
      seed: 404881578,
      profile: "scroll",
      wide: true,
      steps: [
        { t: "race", group: 0, settle: "now" },
        { t: "sub", v: 15 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "edit", k: 2, title: 1 },
        { t: "page", w: 2, dir: "after" },
        { t: "answer", pick: 0, how: "stale", at: 0 },
      ],
    },
    {
      why: "a scrolled page brings a changed row again, view 13 (#798)",
      seed: 1795788320,
      profile: "burial",
      wide: true,
      steps: [
        { t: "sub", v: 13 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "sortEdit", org: false, k: 1, value: 4 },
        { t: "page", w: 2, dir: "after" },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
    },
    {
      why: "an own edit under a page in flight, view 11 (#1295)",
      seed: 2003861963,
      profile: "full",
      wide: false,
      steps: [
        { t: "sub", v: 11 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "edit", k: 1, title: 3 },
        { t: "page", w: 0, dir: "after" },
        { t: "onMutation", pick: 0, what: "edit" },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "delete", k: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "rights", what: "narrow", object: 0, scope: 0 },
        { t: "purgeScope", org: false, scope: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "close", reason: "disposed" },
        { t: "ownFirst", scope: 0 },
      ],
    },
    {
      why: "a move and a change of the sort field under a page in flight, view 15 (#798)",
      seed: -1169574428,
      profile: "scroll",
      wide: true,
      steps: [
        { t: "sub", v: 15 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "edit", k: 0, title: 0 },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "page", w: 2, dir: "after" },
        { t: "sortEdit", org: false, k: 3, value: 0 },
        { t: "follow", pick: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "visible", v: 0, on: false },
        { t: "purgeKey", org: false, k: 0 },
        { t: "return", minAge: 1000 },
        { t: "sub", v: 13 },
        { t: "write", k: 1, lazy: true, base: 0, based: true, same: false },
        { t: "move", k: 0 },
        { t: "answer", pick: 2, how: "missing", at: 0 },
      ],
    },
  ] satisfies {
    why: string
    seed: number
    profile: Profile
    wide: boolean
    steps: Step[]
  }[])(
    "flags a row whose sort value left the one it was placed by: $why (seed $seed)",
    async ({ seed, profile, wide, steps }) => {
      await withJitter(seed, () =>
        modelRun(
          runModel(
            steps,
            false,
            profile,
            [],
            true,
            true,
            true,
            REVALIDATE_MS,
            true,
            { beforeWrite: false, ...(wide ? { wide: {} } : {}) }
          )
        )
      )
    }
  )

  // Місце ключа вирішує рядок відповіді, а не рядок сховища, і перша його поява
  // у відповіді: закріплені сиди профілів цих станів не досягають.
  it.each([
    {
      why: "a page answers with an older row than the stored one",
      over: false,
      steps: [
        { t: "sub", v: 11 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "page", w: 0, dir: "after" },
        { t: "edit", k: 2, title: 0 },
        { t: "sub", v: 1 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
      ],
    },
    // Цей реплей закріплює читання відповіді оракулом (`answeredRows` бере
    // першу появу ключа). Правило ядра він не тримає: до подвоєння в
    // `writePage` модель не доходить; його тримає `row-placement.test.ts`,
    // «full over the limit: a key the answer carries twice…».
    {
      why: "a load over the limit answers a key twice",
      over: true,
      steps: [
        { t: "sub", v: 5 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "edit", k: 0, title: 3 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
    },
  ] satisfies { why: string; over: boolean; steps: Step[] }[])(
    "judges a key by the answer row that placed it: $why",
    async ({ over, steps }) => {
      await withJitter(1, () =>
        modelRun(
          runModel(
            steps,
            false,
            "full",
            [],
            true,
            true,
            true,
            REVALIDATE_MS,
            true,
            {
              beforeWrite: false,
              wide: over ? { fullLimit: WIDE_FULL_LIMIT } : {},
            }
          )
        )
      )
    }
  )

  // #361: ТЧ власника тримала рядок, картку показано зі сховища, ТЧ відпущено,
  // рядок на сервері змінився без сигналу. Кроками, а не сидом: шлях сида
  // залежить від генератора.
  it("replays the card shown from the store whose other holder left (#361)", async () => {
    runState.o3Checks = 0
    await withJitter(1, () =>
      modelRun(
        runModel(
          [
            { t: "hideSection", state: "held", then: "none", evict: false },
            { t: "sub", v: 2 },
            { t: "unsub", v: 0, release: true },
            { t: "answer", pick: 0, how: "stale", at: 0 },
            { t: "revalidate", org: true, visibleOnly: false },
            { t: "purgeScope", org: false, scope: 1 },
            { t: "slow", v: 9 },
            { t: "unsub", v: 0, release: false },
            { t: "disconnect", channel: 0, join: false },
            { t: "hide", org: true, k: 0 },
            { t: "edit", k: 0, title: 0 },
            { t: "answer", pick: 0, how: "missing", at: 0 },
            { t: "purgeKey", org: false, k: 1 },
          ],
          false,
          "full"
        )
      )
    )
    assertO3Evaluated(runState.o3Checks, "replay of #361")
  })

  // #1067: рядок сторінки `loadAfter` відкинув новіший доказ відсутності; ядро
  // перечитало ту саму сторінку, і у вікно вона входить цілою, за краєм.
  it("accepts a re-read of the edge page of a window whose first answer was rejected (#1067)", async () => {
    const steps: Step[] = [
      { t: "sub", v: 11 },
      { t: "sub", v: 3 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "page", w: 0, dir: "after" },
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "unsub", v: 3, release: false },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "move", k: 0 },
      { t: "epoch", which: 0 },
      { t: "time", ms: 500 },
      { t: "answer", pick: 0, how: "missing", at: 1 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      { t: "edit", k: 0, title: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "sub", v: 0 },
      { t: "unsub", v: 0, release: true },
    ]
    await withJitter(1, () =>
      modelRun(runModel(steps, false, "full", [], true))
    )
  })

  // Межа дозволу: сторінка по два рядки, у польоті одна, і входить вона цілою.
  it.each([
    { why: "a page after the end", now: "abcdef", grew: true },
    { why: "a page before the start", now: "efabcd", grew: true },
    { why: "a row inside the last page", now: "abced", grew: false },
    { why: "a row inside the first page", now: "aebcd", grew: false },
    { why: "a row between the edge pages", now: "abecd", grew: false },
    { why: "old keys in another order", now: "abdce", grew: false },
    { why: "an old key lost", now: "abcefg", grew: false },
    { why: "more rows than one page", now: "abcdefg", grew: false },
  ])("a window page in flight: $why → $grew (#1067)", ({ now, grew }) => {
    expect(grewAtEdge([..."abcd"], [...now], 1, 2)).toBe(grew)
    expect(grewAtEdge([..."abcd"], [...now], 0, 2)).toBe(false)
  })

  // #887: назву ключа 3 до запису змінила чужа правка, тож підтвердження
  // власної правки `notes` приносить рядок поза фільтром вигляду 6, і той
  // виходить зі складу («Суд власного запису — одна точка»). Старий профіль
  // черги запису не веде, але суд цей має знати.
  it("lets the own write of an old profile leave a view whose filter refuses its confirmed row (#887)", async () => {
    const steps: Step[] = [
      { t: "sub", v: 6 },
      { t: "answer", pick: 0, how: "missing", at: 4 },
      { t: "edit", k: 2, title: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 0, how: "unavailable", at: 0 },
      { t: "update", k: 2, lazy: true, base: 1 },
      { t: "move", k: 0 },
      { t: "purgeKey", org: false, k: 0 },
      { t: "return", minAge: 1000 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "sub", v: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "sub", v: 0 },
    ]
    await withJitter(1, () => modelRun(runModel(steps, false, "full")))
  })

  // Виправдання вище діє лише на кроці свого підтвердження: рядок, який
  // користувач повернув оновленням, системне перечитування прибрати не сміє.
  it("excuses the leave of an own write only at the step that confirms it (#887)", async () => {
    const ok: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
    const steps: Step[] = [
      { t: "sub", v: 6 },
      ok,
      { t: "edit", k: 2, title: 0 },
      { t: "update", k: 2, lazy: true, base: 1 },
      { t: "run", pick: 0, how: "ok", at: 0 },
      ok,
      ok,
      { t: "edit", k: 2, title: 3 },
      { t: "refresh", v: 6, showNew: false },
      ok,
      ok,
      { t: "edit", k: 2, title: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      ok,
      ok,
    ]
    await expect(
      modelRun(runModel(steps, false, "full", ["reread-changes-layout"], true))
    ).rejects.toThrow(/view 6 composition/)
    // Контроль: без дефекту той самий прогін зелений.
    await withJitter(1, () =>
      modelRun(runModel(steps, false, "full", [], true))
    )
  })

  // #1089: `purgeKey` зсуває горизонт витіснення власника ТЧ, і вигляд 4
  // дістає вимогу «ціль відстала від шапки». Її читає перший `commit`, що
  // зачепив вигляд, — тут він на `resume`, і вік вигляду його не стримує.
  it("lets `resume` read a young section whose header requirement stands (#1089)", async () => {
    const steps: Step[] = [
      { t: "hideSection", state: "mounted", then: "none", evict: false },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "gap", k: 0, remove: false },
      { t: "rights", what: "lose", object: 0, scope: 0 },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
      { t: "purgeKey", org: false, k: 0 },
      { t: "resume" },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "page", w: 0, dir: "after" },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "rights", what: "lose", object: 0, scope: 0 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "purgeKey", org: false, k: 0 },
      { t: "run", pick: 0, how: "conflict", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "markStale", k: 0, plus: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
    ]
    await withJitter(1, () =>
      modelRun(
        runModel(
          steps,
          false,
          "scroll",
          [],
          true,
          true,
          false,
          REVALIDATE_MS,
          false
        )
      )
    )
  })

  // #1233: `purge` скасовує сторінку в польоті, і ядро одразу читає вигляд за
  // вимогою складу. Модель вважала сторінку відкритою до відповіді й називала
  // це читання зайвим.
  const CANCELLED_PAGE: Step[] = [
    { t: "sub", v: 12 },
    { t: "answer", pick: 0, how: "ok", at: 0 },
    { t: "page", w: 1, dir: "after" },
    { t: "hide", org: false, k: 0 },
    { t: "stale", org: false },
    { t: "answer", pick: 0, how: "forbidden", at: 0 },
    { t: "onMutation", pick: 0, what: "purge" },
    { t: "unsub", v: 0, release: true },
    { t: "return", minAge: 1000 },
  ]
  it.each<{ jitter: number; rights: boolean; steps: Step[] }>([
    {
      jitter: 1,
      rights: false,
      steps: CANCELLED_PAGE,
    },
    {
      jitter: 443293908,
      rights: true,
      steps: [
        { t: "sub", v: 11 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "gap", k: 0, remove: false },
        { t: "closeInFlight" },
        { t: "race", group: 0, settle: "now" },
        { t: "answer", pick: 0, how: "forbidden", at: 0 },
        { t: "answer", pick: 2, how: "unavailable", at: 0 },
        { t: "page", w: 0, dir: "after" },
        { t: "purgeKey", org: false, k: 0 },
        { t: "return", minAge: 1000 },
      ],
    },
  ])(
    "lets a cancelled page free its view for the read of a requirement (#1233, jitter $jitter)",
    async ({ jitter, rights, steps }) => {
      await withJitter(jitter, () =>
        modelRun(runModel(steps, false, "full", [], true, rights))
      )
    }
  )

  // Скасування виправдовує одне читання, а не всі наступні: щойно прочитаний
  // вигляд молодий, і зайве читання суддя ловить.
  it("still catches a read of a young view after its page was cancelled (#1233)", async () => {
    const steps: Step[] = [
      ...CANCELLED_PAGE,
      ...Array.from({ length: 6 }, (): Step => {
        return { t: "answer", pick: 0, how: "ok", at: 0 }
      }),
      { t: "return", minAge: 1000 },
    ]
    const run = (defects: readonly DefectFlag[]) =>
      withJitter(1, () => modelRun(runModel(steps, false, "full", defects)))
    await run([])
    await expect(run(["min-age-ignored"])).rejects.toThrow(
      'step 15 {"t":"return","minAge":1000}: a view younger than the limit was re-read'
    )
  })

  // #1304: за межею відкинутих ядро паузи не ставить, а відмова сторінки стирає
  // з вигляду `EPOCH_UNAVAILABLE`, тож `return` читає старий вигляд. Модель
  // рахувала паузу й за межею.
  it("owes no discard pause past the discard bound (#1304)", async () => {
    const steps: Step[] = [
      { t: "sub", v: 12 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "closeInFlight" },
      { t: "page", w: 1, dir: "after" },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
      { t: "return", minAge: 1000 },
    ]
    await withJitter(775238014, () => modelRun(runModel(steps, false, "full")))
  })

  // #1305: канал прав приєднався повторно без `recovered`, і вимога знімка
  // читає його у вікні джитера й на прихованій вкладці. О4 знав лише читання.
  it("admits the rights read a rejoined channel asked for on a hidden tab (#1305)", async () => {
    const steps: Step[] = [
      { t: "suspend" },
      { t: "refreshTokens" },
      { t: "refreshTokens" },
      { t: "time", ms: 500 },
    ]
    await withJitter(1379813034, () =>
      modelRun(
        runModel(
          steps,
          true,
          "full",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          true,
          { beforeWrite: false }
        )
      )
    )
  })

  // #815: шапку приносить і читання з відбором, і сторінка вікна. О2 судив текст
  // запиту й визнавав лише читання за ключем чи без відбору.
  it.each<{
    jitter: number
    by: string
    profile: Profile
    steps: Step[]
  }>([
    {
      jitter: 1946334601,
      by: "a filtered read",
      profile: "full",
      steps: [
        { t: "hideSection", state: "held", then: "none", evict: false },
        { t: "write", k: 3, lazy: false, base: 0, based: true, same: false },
        { t: "onMutation", pick: 0, what: "edit" },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "sub", v: 15 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
    },
    {
      jitter: 1058766449,
      by: "a window page",
      profile: "scroll",
      steps: [
        { t: "sub", v: 0 },
        { t: "hideSection", state: "flight", then: "none", evict: false },
        { t: "sub", v: 13 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "sortEdit", org: false, k: 0, value: 3 },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "page", w: 2, dir: "after" },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
    },
  ])(
    "takes the header $by brought as the proof of its target (#815)",
    async ({ jitter, profile, steps }) => {
      await withJitter(jitter, () =>
        modelRun(
          runModel(
            steps,
            false,
            profile,
            [],
            true,
            true,
            true,
            REVALIDATE_MS,
            true,
            { beforeWrite: false, wide: {} }
          )
        )
      )
    }
  )

  // #815: читання за ключем шапки відповіло «рядка немає», і слот `removed` —
  // теж доказ (контрольний прогін самотесту `write-back-lifts-hidden`).
  it("takes the accepted absence of the header as the proof of its target (#815)", async () => {
    const steps: Step[] = [
      { t: "move", k: 0 },
      { t: "answer", pick: 1, how: "stale", at: 6 },
      { t: "purgeKey", org: false, k: 0 },
      { t: "sub", v: 6 },
      { t: "hideSection", state: "held", then: "none", evict: true },
      { t: "answer", pick: 5, how: "ok", at: 4 },
      { t: "move", k: 3 },
      { t: "create", scope: 1 },
      { t: "update", k: 3, lazy: false, base: 0 },
      { t: "run", pick: 1, how: "ok", at: 1 },
      { t: "sub", v: 9 },
      { t: "suspend" },
      { t: "answer", pick: 5, how: "stale", at: 2 },
      { t: "answer", pick: 1, how: "missing", at: 5 },
      { t: "epoch", which: 2 },
      { t: "purgeKey", org: true, k: 2 },
      { t: "unsub", v: 11, release: true },
      { t: "answer", pick: 6, how: "missing", at: 0 },
      { t: "run", pick: 2, how: "ok", at: 0 },
      { t: "answer", pick: 7, how: "missing", at: 6 },
      { t: "return", minAge: 5000 },
      { t: "answer", pick: 1, how: "missing", at: 5 },
      { t: "return", minAge: 1000 },
      { t: "epoch", which: 2 },
      { t: "answer", pick: 1, how: "stale", at: 1 },
    ]
    await withJitter(true, () => modelRun(runModel(steps, false, "scroll")))
  })

  // #1294: видалену організацію тримає лише `include` вигляду задач. Її
  // позначку епохи читає такт цього вигляду, і `sync()` називає його строк.
  // Останні кроки доводять до строку: О2 чекає, що читання ціль просило.
  it("names and keeps the deadline of a row held through `include` (#1294)", async () => {
    const steps: Step[] = [
      { t: "ownFirst", scope: 0 },
      { t: "sub", v: 13 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "sortEdit", org: false, k: 0, value: 2 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "sub", v: 15 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "edit", k: 0, title: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "epoch", which: 2 },
      { t: "hideSection", state: "held", then: "sub", evict: false },
      { t: "answer", pick: 6, how: "missing", at: 0 },
      { t: "sub", v: 14 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "sortEdit", org: true, k: 0, value: 0 },
      { t: "revalidate", org: true, visibleOnly: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "sub", v: 13 },
      { t: "sub", v: 0 },
      { t: "churn", v: 0, scroll: true },
      { t: "onMutation", pick: 0, what: "edit" },
      { t: "slow", v: 0 },
      { t: "edit", k: 0, title: 0 },
      { t: "time", ms: 500 },
      { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
      { t: "refresh", v: 13, showNew: false },
      { t: "sub", v: 15 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "edit", k: 0, title: 0 },
      { t: "revalidate", org: false, visibleOnly: false },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "time", ms: REVALIDATE_MS },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
    ]
    await withJitter(1634490871, () =>
      modelRun(
        runModel(
          steps,
          false,
          "full",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          true,
          { beforeWrite: false, wide: { fullLimit: WIDE_FULL_LIMIT } }
        )
      )
    )
  })

  // #1323: `resume()` пускає хвилю приєднання одразу, її вимога складу чекає
  // сторінки в дорозі, а після сторінки ядро вигляд читає (О2, О3).
  // Поряд — `return`, у якому молодий вигляд читає вимога, що вже стояла.
  it.each<{ jitter: number; name: string; profile: Profile; steps: Step[] }>([
    {
      jitter: 1867050527,
      name: "resume over a page and a waiting wave",
      profile: "full",
      steps: [
        { t: "sub", v: 12 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "churn", v: 0, scroll: false },
        { t: "refreshTokens" },
        { t: "page", w: 1, dir: "after" },
        { t: "resume" },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
    },
    {
      jitter: 819758560,
      name: "resume over a page and a refused channel",
      profile: "full",
      steps: [
        { t: "rights", what: "lose", object: 0, scope: 0 },
        { t: "sub", v: 11 },
        { t: "join", ch: 1, recovered: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "time", ms: 500 },
        { t: "slow", v: 0 },
        { t: "page", w: 0, dir: "after" },
        { t: "rights", what: "lose", object: 0, scope: 0 },
        { t: "chanAuth", ch: 0 },
        { t: "return", minAge: 1000 },
        { t: "run", pick: 0, how: "internal", at: 0 },
        { t: "resume" },
      ],
    },
    {
      jitter: 1928996758,
      name: "return over a requirement that already stood",
      profile: "burial",
      steps: [
        { t: "churn", v: 6, scroll: false },
        { t: "rights", what: "lose", object: 0, scope: 0 },
        { t: "delete", k: 0 },
        { t: "answer", pick: 0, how: "missing", at: 1 },
        { t: "sub", v: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "race", group: 4, settle: "now" },
        { t: "answer", pick: 1, how: "missing", at: 0 },
        { t: "return", minAge: 1000 },
      ],
    },
  ])(
    "knows which read of a requirement a step waits for: $name (#1323)",
    async ({ jitter, profile, steps }) => {
      await withJitter(jitter, () =>
        modelRun(runModel(steps, false, profile, [], true, true, true))
      )
    }
  )

  // #815: стан сховища береться в мить осідання читання: наприкінці кроку
  // звільнений вигляд уже забрав рядок шапки.
  it("takes a header read by a view released in the same step as a proof (#815)", async () => {
    const steps: Step[] = [
      { t: "preload", v: 2, short: false },
      { t: "answer", pick: 0, how: "missing", at: 1 },
      { t: "churn", v: 0, scroll: false },
      { t: "churn", v: 4, scroll: false },
    ]
    await withJitter(2037259212, () =>
      modelRun(
        runModel(
          steps,
          false,
          "full",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          true,
          { beforeWrite: false }
        )
      )
    )
  })

  // Вимога виправдовує читання молодого вигляду лише тоді, коли стоїть: спокійний
  // вигляд без вимоги `return` не читає, і зайве читання суддя ловить.
  it("catches a read of an idle young view without a requirement (#1323)", async () => {
    const steps: Step[] = [
      { t: "sub", v: 0 },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "return", minAge: 1000 },
    ]
    const run = (defects: readonly DefectFlag[]) =>
      withJitter(1, () => modelRun(runModel(steps, false, "full", defects)))
    await run([])
    await expect(run(["min-age-ignored"])).rejects.toThrow(
      "a view younger than the limit was re-read"
    )
  })

  // #1305: крок часу довший за вікно джитера: читання прав, попросене до кроку,
  // годинник моделі позначає кінцем кроку.
  it("admits the rights read a channel asked for before a long step of time (#1305)", async () => {
    const steps: Step[] = [
      { t: "return", minAge: 1000 },
      { t: "refreshTokens" },
      { t: "chanAuth", ch: 0 },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
      { t: "answer", pick: 0, how: "missing", at: 0 },
      { t: "lines", qty: 0 },
      { t: "refreshTokens" },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "purgeKey", org: false, k: 0 },
      { t: "suspend" },
      { t: "time", ms: 5000 },
    ]
    await withJitter(1789302920, () =>
      modelRun(runModel(steps, false, "full", [], true, true, true))
    )
  })

  // #1345: перший запит сторінки з `include` відповів, а другий, по цілі, стоїть
  // у черзі обмежувача. Сторінка ще летить, тож строку вигляд не має.
  it("knows a page whose read of the targets waits for a free slot (#1345)", async () => {
    const steps: Step[] = [
      { t: "sub", v: 0 },
      { t: "race", group: 0, settle: "now" },
      { t: "move", k: 1 },
      { t: "answer", pick: 0, how: "forbidden", at: 0 },
      { t: "sub", v: 12 },
      { t: "answer", pick: 0, how: "stale", at: 0 },
      { t: "race", group: 4, settle: "now" },
      { t: "outage", steps: 2 },
      { t: "rights", what: "regain", object: 0, scope: 0 },
      { t: "race", group: 3, settle: "now" },
      { t: "page", w: 1, dir: "after" },
      { t: "rights", what: "same", object: 0, scope: 0 },
      { t: "churn", v: 0, scroll: true },
      { t: "race", group: 0, settle: "now" },
      { t: "answer", pick: 1, how: "missing", at: 0 },
      { t: "answer", pick: 1, how: "stale", at: 3 },
    ]
    await withJitter(290544787, () =>
      modelRun(runModel(steps, false, "full", [], true, true))
    )
  })

  // #1182: крок `closeInFlight` без запису в дорозі доводить сесію до межі
  // відкинутих (`exhaust`) і чекає понад інтервал. Планувальник виходив за
  // межею для всіх цілей, тож вимога знімка прав стояла з минулим строком.
  it("reads the rights by the deadline of their requirement past the discard bound (#1182)", async () => {
    const steps: Step[] = [
      { t: "refreshTokens" },
      { t: "refreshTokens" },
      { t: "closeInFlight" },
      { t: "answer", pick: 0, how: "ok", at: 0 },
      { t: "ahead", pick: 0, own: false },
      { t: "act", k: 0, act: "retry" },
      { t: "ahead", pick: 0, own: false },
      { t: "hide", org: false, k: 0 },
      { t: "cancelAhead", pick: 0 },
      { t: "rights", what: "lose", object: 0, scope: 0 },
      { t: "run", pick: 0, how: "conflict", at: 0 },
      {
        t: "signal",
        org: false,
        k: 0,
        op: "update",
        ch: 0,
        ver: 0,
        change: false,
      },
      { t: "answer", pick: 0, how: "stale", at: 0 },
    ]
    await withJitter(1, () =>
      modelRun(
        runModel(
          steps,
          true,
          "full",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          true,
          {
            beforeWrite: false,
          }
        )
      )
    )
  })

  // #942 Б0: пауза відкинутих росте з кожним відкинутим проходом. Два
  // перечитування поспіль відповідають покинутою епохою (A → B → A); після
  // другого такт читає не раніше ніж через подвоєну паузу.
  it("does not let the tick read inside the doubled pause after two discarded re-reads (#942)", async () => {
    const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
    const reread: Step = { t: "revalidate", org: false, visibleOnly: false }
    const pause: Step = { t: "time", ms: DISCARD_PAUSE_MS }
    const steps: Step[] = [
      { t: "sub", v: 0 },
      answer,
      { t: "epoch", which: 1 },
      reread,
      answer,
      { t: "epoch", which: 2 },
      reread,
      answer,
      { t: "epoch", which: 1 },
      reread,
      answer,
      pause,
      answer,
      pause,
      answer,
    ]
    // Розкид строку перемикання епохи не має потрапити в межі паузи.
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    try {
      await withJitter("own", () => modelRun(runModel(steps, false, "full")))
    } finally {
      vi.mocked(Math.random).mockRestore()
    }
  })

  // #942 Б0: вимога «склад не підтверджено» чекає сторінки, що летить чи чекає
  // повтору, тож вигляд доти строку не має, і `return` з `resume` його не
  // читають (`client-data.md` «Ціль і вимога»). Приймач ставить вимогу, поки
  // сторінка вікна без відповіді; щойно сторінка осіла — застосована чи
  // збійна, — читання вигляду чи його строк обов'язкові.
  const answer = (how: "ok" | "unavailable" = "ok", pick = 0): Step => ({
    t: "answer",
    pick,
    how,
    at: 0,
  })
  const race: Step = { t: "race", group: 0, settle: "now" }
  const pageOverRequirement: readonly Step[] = [
    { t: "ownFirst", scope: 0 },
    { t: "rights", what: "lose", object: 0, scope: 0 },
    { t: "page", w: 0, dir: "after" },
    race,
  ]
  // Два читання кроку `race`: після них у польоті лише сторінка.
  const pageAlone = [...pageOverRequirement, answer(), answer()]
  const aged: Step = { t: "time", ms: 600 }
  const judgePage = async (
    jitter: number,
    steps: readonly Step[],
    judge = true
  ) => {
    await withJitter(jitter, () =>
      modelRun(
        runModel(
          steps,
          false,
          "scroll",
          [],
          true,
          true,
          true,
          REVALIDATE_MS,
          judge,
          { beforeWrite: false, wide: {} }
        )
      )
    )
  }
  // `return` читає молодий вигляд лише за вимогою, яка нікого не чекає
  // (`client-data.md` «Ціль і вимога»): у паузі збою й поки летить сторінка
  // вимога вигляду не виправдовує, і зайве читання суддя ловить.
  it.each<{
    waits: string
    jitter: number
    profile: Profile
    steps: readonly Step[]
  }>([
    {
      waits: "its page",
      jitter: 1,
      profile: "full",
      // Сигнали лишають вимогу складу, а сторінка ще летить.
      steps: [
        { t: "sub", v: 12 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        {
          t: "signal",
          org: true,
          k: 2,
          op: "garbage",
          ch: 1,
          ver: 0,
          change: false,
        },
        { t: "update", k: 3, lazy: true, base: 2 },
        { t: "page", w: 1, dir: "after" },
        { t: "answer", pick: 1, how: "missing", at: 1 },
        { t: "time", ms: 1000 },
        {
          t: "signal",
          org: false,
          k: 4,
          op: "create",
          ch: 0,
          ver: 1,
          change: false,
        },
        { t: "time", ms: 500 },
        { t: "answer", pick: 4, how: "unavailable", at: 6 },
      ],
    },
    {
      waits: "the pause of a failure",
      jitter: 1,
      profile: "scroll",
      steps: [...pageAlone, answer(), answer("unavailable")],
    },
  ])(
    "catches `return` reading a young view whose requirement waits for $waits (#1323)",
    async ({ jitter, profile, steps }) => {
      const list: Step[] = [...steps, { t: "return", minAge: 1000 }]
      const run = (defects: readonly DefectFlag[]) =>
        withJitter(jitter, () =>
          modelRun(
            runModel(
              list,
              false,
              profile,
              defects,
              true,
              true,
              true,
              REVALIDATE_MS,
              true,
              { beforeWrite: false, wide: {} }
            )
          )
        )
      await run([])
      await expect(run(["min-age-ignored"])).rejects.toThrow(
        "a view younger than the limit was re-read"
      )
    }
  )

  it.each<{ jitter: number; page: string; steps: readonly Step[] }>([
    { jitter: 1, page: "stands unanswered", steps: pageOverRequirement },
    { jitter: 1, page: "is applied", steps: [...pageAlone, answer()] },
    { jitter: 1, page: "failed", steps: [...pageAlone, answer("unavailable")] },
    {
      jitter: 1,
      page: "stands over `return` without a limit",
      steps: [...pageAlone, { t: "return", minAge: 0 }],
    },
    {
      jitter: 1,
      page: "stands over `return` of an aged view",
      steps: [...pageAlone, aged, { t: "return", minAge: 500 }],
    },
    {
      jitter: 1,
      page: "stands over `resume` of an aged view",
      steps: [...pageAlone, aged, { t: "suspend" }, { t: "resume" }],
    },
  ])(
    "judges a view with a requirement while its page $page (#942)",
    async ({ jitter, steps }) => {
      await judgePage(jitter, steps)
    }
  )

  // Відповідь сторінки відкинуто (епохи A → B → A): вимога чекає паузи й
  // повтору P2, а після них вигляд знову читають. Без О1–О4: О2 хибно судить
  // політ сторінки в паузі (#1098).
  it("judges a view with a requirement through the pause of its discarded page and its repeat (#942)", async () => {
    await judgePage(
      1,
      [
        ...pageOverRequirement,
        { t: "epoch", which: 2 },
        answer(),
        answer(),
        { t: "time", ms: REVALIDATE_MS },
        answer(),
        race,
        { t: "epoch", which: 1 },
        answer("ok", 2),
        answer(),
        answer(),
        { t: "time", ms: 10 * DISCARD_PAUSE_MS },
        // Збій повтору епохи не несе: строк перемикання епохи не заступає
        // строку вимоги, і суд бачить саме його.
        answer("unavailable"),
      ],
      false
    )
  })

  // Повтори #813: яка подія стерла чергу якого ключа, знає один вивід
  // (`journal-facts.ts`). Доти три копії обліку розходились, і модель
  // закидала ядру втрату чи зайве стирання, якого не було.
  it.each<{
    jitter: number
    name: string
    steps: Step[]
    pre: boolean
    profile: Profile
    wide?: { fullLimit?: number }
  }>([
    {
      jitter: 1,
      name: "an absence read before an edit and applied after it (#1187)",
      pre: true,
      profile: "scroll",
      steps: [
        { t: "sub", v: 11 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "race", group: 5, settle: "now" },
        { t: "answer", pick: 5, how: "missing", at: 1 },
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "conflict", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "answer", pick: 0, how: "forbidden", at: 0 },
        { t: "purgeKey", org: false, k: 0 },
        { t: "chanAuth", ch: 0 },
      ],
    },
    {
      jitter: 1,
      name: "a pair purge of a key queue with a call in flight (#1168, seed one)",
      pre: false,
      profile: "full",
      steps: [
        { t: "write", k: 2, lazy: false, base: 2, based: true, same: false },
        { t: "write", k: 2, lazy: true, base: 2, based: true, same: false },
        { t: "mark", k: 2, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "sub", v: 1 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 3, lazy: false, base: 0, based: true, same: false },
        { t: "sub", v: 0 },
        { t: "overwrite", pick: 0 },
        { t: "epoch", which: 0 },
        { t: "time", ms: 500 },
        { t: "race", group: 0, settle: "later" },
        { t: "race", group: 0, settle: "now" },
        { t: "preload", v: 0, short: false },
        { t: "sub", v: 0 },
        { t: "refresh", v: 0, showNew: false },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "sub", v: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
    },
    {
      jitter: 1,
      name: "a pair purge of a key queue with a call in flight (#1168, seed two)",
      pre: true,
      profile: "burial",
      steps: [
        { t: "hideSection", state: "mounted", then: "none", evict: false },
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 0, lazy: false, base: 1, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "churn", v: 7, scroll: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 3, lazy: false, base: 0, based: true, same: false },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "time", ms: 5000 },
        { t: "write", k: 3, lazy: true, base: 0, based: true, same: false },
        { t: "purgeScope", org: false, scope: 0 },
        { t: "purgeKey", org: false, k: 0 },
        { t: "rehydrate" },
        { t: "rights", what: "hold", object: 0, scope: 0 },
        { t: "act", k: 0, act: "retry" },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "churn", v: 0, scroll: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "return", minAge: 1000 },
      ],
    },
    {
      jitter: 1,
      name: "a removed row no view shows for a while (#1177)",
      pre: false,
      profile: "scroll",
      wide: {},
      steps: [
        { t: "sub", v: 15 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "edit", k: 3, title: 0 },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "unsub", v: 15, release: false },
        { t: "unsub", v: 13, release: true },
        { t: "sub", v: 15 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "edit", k: 0, title: 0 },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "cancelAhead", pick: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "unsub", v: 15, release: false },
        { t: "run", pick: 0, how: "unavailable", at: 0 },
        { t: "sub", v: 13 },
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "act", k: 0, act: "retry" },
        { t: "return", minAge: 1000 },
        { t: "chanAuth", ch: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "hide", org: false, k: 0 },
        { t: "run", pick: 0, how: "forbidden", at: 0 },
        { t: "run", pick: 0, how: "unavailable", at: 0 },
      ],
    },
    {
      jitter: 1,
      name: "a discarded answer «no row» of an abandoned epoch",
      pre: false,
      profile: "full",
      steps: [
        { t: "sub", v: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "epoch", which: 2 },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "delete", k: 0 },
        { t: "epoch", which: 1 },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
      ],
    },
    {
      jitter: 1,
      name: "a row removed while no view showed it, edited, then shown by a mount (seed 504)",
      pre: false,
      profile: "burial",
      steps: [
        { t: "write", k: 3, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 3, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "preload", v: 6, short: false },
        { t: "write", k: 3, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 3, lazy: true, base: 0, based: true, same: false },
        { t: "mark", k: 3, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "sub", v: 6 },
        { t: "rights", what: "narrow", object: 0, scope: 0 },
        { t: "refresh", v: 0, showNew: false },
        { t: "ahead", pick: 0, own: false },
        { t: "disconnect", channel: 0, join: false },
        { t: "purgeKey", org: false, k: 0 },
        { t: "page", w: 0, dir: "after" },
        { t: "churn", v: 0, scroll: false },
        { t: "purgeKey", org: false, k: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
      ],
    },
    {
      jitter: 1,
      name: "a row removed while no view showed it, edited, then shown by a churn (seed 612)",
      pre: false,
      profile: "full",
      steps: [
        { t: "sub", v: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "rights", what: "hold", object: 1, scope: 0 },
        { t: "preload", v: 12, short: false },
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 2, lazy: true, base: 0, based: true, same: false },
        { t: "mark", k: 2, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "ahead", pick: 0, own: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "rights", what: "regain", object: 0, scope: 0 },
        { t: "answer", pick: 4, how: "missing", at: 0 },
        { t: "update", k: 2, lazy: false, base: 0 },
        { t: "churn", v: 6, scroll: true },
        { t: "ahead", pick: 0, own: false },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "rights", what: "narrow", object: 0, scope: 0 },
        { t: "ahead", pick: 0, own: false },
        { t: "onMutation", pick: 0, what: "edit" },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "ahead", pick: 0, own: false },
      ],
    },
  ])(
    "agrees with the core which queue was erased: $name",
    async ({ jitter, steps, pre, profile, wide }) => {
      await withJitter(jitter, () =>
        modelRun(
          runModel(
            steps,
            pre,
            profile,
            [],
            true,
            true,
            true,
            REVALIDATE_MS,
            true,
            {
              beforeWrite: false,
              ...(wide === undefined ? {} : { wide }),
            }
          )
        )
      )
    }
  )
  // Одне правило покриття (спека відмови поля §5.4, §5.13 ЗП-3): на базі ядро
  // лишало покриту відмову без бази та відмовляло межею на зайнятому ключі.
  // Решта — про модель (#1207): вона вважала, що стерта новіша не покриває
  // нікого, а та ще стояла в журналі, коли забирала відмову. Сид 624 це
  // правило не ловить: там стирання й `ok` новішої — один крок, і модель не
  // датувала його миттю осідання (`dateErasures`).
  it.each<{
    jitters: readonly Jitter[]
    name: string
    steps: Step[]
    pre: boolean
    profile: Profile
  }>([
    {
      jitters: [true, 35],
      name: "a covered refusal stays (seed 13)",
      pre: false,
      profile: "full",
      steps: [
        { t: "preload", v: 0, short: false },
        { t: "sub", v: 4 },
        { t: "sub", v: 8 },
        { t: "answer", pick: 1, how: "ok", at: 0 },
        { t: "answer", pick: 3, how: "ok", at: 0 },
        { t: "sub", v: 5 },
        { t: "write", k: 3, lazy: false, base: 2, based: true, same: false },
        { t: "mark", k: 3, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "churn", v: 2, scroll: true },
        { t: "answer", pick: 0, how: "missing", at: 4 },
        { t: "run", pick: 0, how: "conflict", at: 0 },
        { t: "answer", pick: 1, how: "stale", at: 0 },
        { t: "answer", pick: 1, how: "missing", at: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "write", k: 3, lazy: true, base: 0, based: true, same: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "ahead", pick: 0, own: false },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "page", w: 0, dir: "after" },
        { t: "suspend" },
        { t: "run", pick: 0, how: "unavailable", at: 0 },
        { t: "rights", what: "narrow", object: 0, scope: 0 },
        { t: "disconnect", channel: 0, join: false },
      ],
    },
    {
      jitters: [true, 35],
      name: "data.journal-full of a covering call (seed 148)",
      pre: true,
      profile: "scroll",
      steps: [
        { t: "sub", v: 2 },
        { t: "slow", v: 3 },
        { t: "rights", what: "hold", object: 0, scope: 0 },
        { t: "unsub", v: 0, release: true },
        { t: "update", k: 0, lazy: false, base: 0 },
        { t: "unsub", v: 0, release: true },
        { t: "churn", v: 0, scroll: true },
        { t: "write", k: 1, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 1, lazy: true, base: 0, based: true, same: false },
        { t: "mark", k: 1, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "follow", pick: 0 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "run", pick: 0, how: "unavailable", at: 0 },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "write", k: 1, lazy: false, base: 0, based: true, same: false },
        { t: "cancelAhead", pick: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 0, lazy: true, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "churn", v: 0, scroll: false },
      ],
    },
    {
      jitters: [true, 35],
      name: "refused, then the newer erased in one step (seed 62)",
      pre: false,
      profile: "full",
      steps: [
        { t: "rights", what: "lose", object: 0, scope: 1 },
        { t: "race", group: 1, settle: "now" },
        { t: "sub", v: 0 },
        { t: "time", ms: 500 },
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 2, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 4, how: "ok", at: 0 },
        { t: "race", group: 1, settle: "now" },
        { t: "answer", pick: 6, how: "missing", at: 0 },
        { t: "return", minAge: 1000 },
        { t: "follow", pick: 0 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "rights", what: "lose", object: 0, scope: 0 },
        { t: "answer", pick: 6, how: "ok", at: 0 },
        { t: "follow", pick: 0 },
        { t: "act", k: 0, act: "retry" },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 0, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "replay", pick: 0 },
        { t: "onMutation", pick: 0, what: "edit" },
        { t: "sub", v: 0 },
        { t: "rights", what: "hold", object: 0, scope: 0 },
        { t: "sub", v: 0 },
        { t: "ahead", pick: 0, own: false },
      ],
    },
    {
      jitters: [true, 35],
      name: "refused, then the newer erased in one step (seed 9207)",
      pre: true,
      profile: "full",
      steps: [
        { t: "mark", k: 0, mark: false, base: 2 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "race", group: 2, settle: "now" },
        { t: "write", k: 4, lazy: false, base: 0, based: true, same: false },
        { t: "hideSection", state: "mounted", then: "none", evict: false },
        { t: "follow", pick: 0 },
        { t: "answer", pick: 1, how: "stale", at: 0 },
        { t: "race", group: 0, settle: "now" },
        { t: "resume" },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "edit", k: 0, title: 0 },
        { t: "gap", k: 0, remove: false },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "rights", what: "lose", object: 0, scope: 1 },
        { t: "delete", k: 0 },
        { t: "overwrite", pick: 0 },
        { t: "answer", pick: 7, how: "missing", at: 0 },
      ],
    },
    {
      jitters: [true, 35],
      name: "refused, then the newer erased in one step (seed 9335)",
      pre: false,
      profile: "full",
      steps: [
        { t: "rights", what: "lose", object: 0, scope: 1 },
        { t: "write", k: 1, lazy: false, base: 0, based: true, same: false },
        { t: "sub", v: 0 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "follow", pick: 0 },
        { t: "race", group: 1, settle: "now" },
        { t: "answer", pick: 2, how: "missing", at: 0 },
        { t: "closeInFlight" },
        { t: "return", minAge: 1000 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "rights", what: "lose", object: 0, scope: 0 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "hide", org: false, k: 0 },
        { t: "ahead", pick: 0, own: false },
        { t: "time", ms: 500 },
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "act", k: 0, act: "retry" },
        { t: "answer", pick: 3, how: "ok", at: 0 },
        { t: "epoch", which: 0 },
        { t: "follow", pick: 0 },
      ],
    },
    {
      jitters: [true, 35],
      name: "erased with a newer one its user then cancels (seed 603)",
      pre: true,
      profile: "full",
      steps: [
        { t: "write", k: 3, lazy: false, base: 2, based: true, same: false },
        { t: "write", k: 3, lazy: true, base: 2, based: true, same: false },
        { t: "mark", k: 3, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "removeMut", k: 3, cancel: true },
      ],
    },
    {
      jitters: [true, 35],
      name: "erased with a newer one that settles ok in the step (seed 624)",
      pre: false,
      profile: "full",
      steps: [
        { t: "ownFirst", scope: 0 },
        { t: "write", k: 2, lazy: false, base: 2, based: true, same: false },
        { t: "update", k: 2, lazy: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "missing", at: 0 },
      ],
    },
    {
      jitters: [true, 35],
      name: "erased with a newer one by a repeated answer «no row» (seed 860)",
      pre: true,
      profile: "full",
      steps: [
        { t: "sub", v: 1 },
        { t: "onMutation", pick: 2, what: "remove" },
        { t: "gap", k: 2, remove: true },
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
        { t: "mark", k: 2, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "ahead", pick: 0, own: false },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "slow", v: 0 },
        { t: "version" },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "ahead", pick: 0, own: false },
        { t: "edit", k: 0, title: 0 },
        { t: "churn", v: 0, scroll: true },
        { t: "revalidate", org: false, visibleOnly: false },
        { t: "run", pick: 0, how: "ok", at: 0 },
      ],
    },
  ])(
    "a refusal leaves for the newer mutation that covers it: $name",
    async ({ jitters, steps, pre, profile }) => {
      // Джитер з реального `Math.random` зсунув би перечитування, і повтор
      // проходив би повз свій дефект; сиди знайдено з цими двома.
      for (const jitter of jitters) {
        await withJitter(jitter, () =>
          modelRun(
            runModel(
              steps,
              pre,
              profile,
              [],
              true,
              true,
              true,
              REVALIDATE_MS,
              true,
              { beforeWrite: false }
            )
          )
        )
      }
    }
  )
})
