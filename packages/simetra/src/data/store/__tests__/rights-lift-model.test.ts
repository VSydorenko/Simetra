import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ServerRow } from "../types"
import { coreInternals } from "../core"
import {
  ORG,
  TASK,
  interruptWithin,
  key,
  modelRun,
  pinRandomness,
  settle,
  settleRuns,
  setup,
  taskValues,
  watch,
} from "./core-support"
import { T, grant, orgRoot, scopes, taskR } from "./rights-support"
import {
  budgetFor,
  innerSeed,
  propertyRun,
  searching,
} from "../../../../test/property-run"

/*
 * Мала модель забороненої пари з винятком `create` кореня
 * (`docs/architecture/client-data.md` «Втрата доступу», «Виняток `create`
 * кореня»): справжнє ядро над фейковим сервером і чотири кроки. Після кожного
 * кроку рядок забороненої пари є в сховищі, лише коли пара належить кореню у
 * вікні або читання рядка почалось після останнього бар'єра (#954).
 *
 * Заборону й мить бар'єра модель рахує зі своїх кроків — списку виданих
 * скоупів, вікон і лічильника бар'єрів, — а не питає в ядра.
 */

type Step =
  | { t: "create" }
  /**
   * Читання нового рядка: пари останнього кореня чи T. `lags` — репліка
   * відстала в правах і бачить рядок попри заборону; `late` — відповідь
   * приходить після наступної відповіді прав.
   */
  | { t: "read"; root: boolean; lags: boolean; late: boolean }
  | { t: "known" }
  | { t: "replace"; grantsT: boolean; grantsRoots: boolean }

const STEP: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ t: fc.constant("create" as const) }),
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("read" as const),
      root: fc.boolean(),
      lags: fc.boolean(),
      late: fc.boolean(),
    }),
  },
  fc.record({ t: fc.constant("known" as const) }),
  fc.record({
    t: fc.constant("replace" as const),
    grantsT: fc.boolean(),
    grantsRoots: fc.boolean(),
  })
)

/** Випадки, без яких інваріант на знятті порожній. */
const seen = {
  /** Зняття на `known` з рядком забороненої пари поза знятими коренями. */
  liftsOverOtherPair: 0,
  /**
   * Читання з вікна, відповідь після зняття на `known`, рядків пари в
   * сховищі не було: надгробка пари немає, відкидає лише бар'єр.
   */
  readsAcrossLift: 0,
}

/** Ядро, фейковий сервер і стан моделі одного прогону. */
function model() {
  const h = setup({
    rightsSnapshot: true,
    objects: [taskR, orgRoot],
    // Власний запис фейк відповідає лише з епохою версій.
    epoch: "e".repeat(64),
    // Утримані читання не забирають місця в перечитувань і частини прав.
    limits: { readParallel: 100 },
  })
  const { fake, core } = h
  const roots: string[] = []
  const open = new Set<string>()
  let granted: readonly string[] = [T]
  let barriers = 0
  /** Рядки моделі: пара й скільки бар'єрів стояло на старті читання. */
  const rows = new Map<
    string,
    { object: string; scope: string; since: number }
  >()
  const late: { scope: string; answer: () => void }[] = []

  // RLS сервера: видані скоупи й корені, чиє членство знімок ще не відбив.
  const showGranted = () => fake.setVisibleScopes([...granted, ...open])
  /** Рядки заборонених пар, що є в сховищі. */
  const deniedStored = () =>
    [...rows].filter(
      ([k, { object, scope }]) =>
        !granted.includes(scope) &&
        !open.has(scope) &&
        coreInternals(core).objects.get(object)!.rows.get(k) !== undefined
    )

  async function start() {
    grant(fake, scopes(T))
    showGranted()
    // Рядок кореня в сховищі тримає склад вигляду коренів.
    watch(core.view({ kind: "full", object: ORG }))
    core.requestRights()
    await settle()
    fake.holdRights = true
  }

  async function create() {
    const result = await core.create(ORG, {}).settled
    const root = (result as { rows: readonly ServerRow[] }).rows[0]!.key
    roots.push(root)
    open.add(root)
    rows.set(root, { object: ORG, scope: root, since: barriers })
    showGranted()
    await settle()
  }

  async function read(s: Extract<Step, { t: "read" }>) {
    const scope = s.root ? roots.at(-1) : T
    if (scope === undefined) return
    const k = key(rows.size + 1)
    // Мить репліки: рядок уже є, а заборони читання ще немає.
    fake.setVisibleScopes(undefined)
    fake.insert(TASK, taskValues(rows.size + 1, { org: scope }))
    const lagging = fake.clock
    showGranted()
    rows.set(k, { object: TASK, scope, since: barriers })
    fake.hold = (r) => r.object === TASK
    watch(core.view({ kind: "card", object: TASK, key: k }))
    await settle()
    fake.hold = undefined
    const held = fake.take()
    const answer = () => held.answer(s.lags ? lagging : held.issuedAt)
    if (s.late) late.push({ scope, answer })
    else answer()
    await settle()
  }

  /** Відповідь частини `rights`; вона знімає вікна всіх коренів. */
  async function answerRights(replaces: boolean) {
    const lifts = !replaces && open.size > 0
    if (lifts) {
      if (deniedStored().length > 0) seen.liftsOverOtherPair++
      const { rows: tasks } = coreInternals(core).objects.get(TASK)!
      const held = new Set([...tasks.keys()].map((k) => rows.get(k)!.scope))
      seen.readsAcrossLift += late.filter(
        ({ scope }) => open.has(scope) && !held.has(scope)
      ).length
    }
    if (replaces || lifts) barriers++
    open.clear()
    showGranted()
    fake.holdRights = false
    core.requestRights()
    fake.releaseRights()
    await settle()
    fake.holdRights = true
    expect(core.rights()?.rightsVersion).toBe(fake.rightsVersion)
  }

  async function step(s: Step) {
    if (s.t === "create") return create()
    if (s.t === "read") return read(s)
    if (s.t === "replace") {
      granted = [...(s.grantsT ? [T] : []), ...(s.grantsRoots ? roots : [])]
      grant(fake, scopes(...granted))
    }
    await answerRights(s.t === "replace")
  }

  async function answerLate() {
    for (const { answer } of late.splice(0)) answer()
    await settle()
  }

  /** Інваріант: рядок забороненої пари — лише з читання після бар'єра. */
  const check = (at: string) =>
    expect(
      deniedStored().filter(([, { since }]) => since < barriers),
      at
    ).toEqual([])

  return { h, start, step, answerLate, check, deniedStored }
}

/** Прогін закриває ядро й таймери й тоді, коли впав. */
async function run(steps: readonly Step[]) {
  const restore = pinRandomness(randomSeed)
  const m = model()
  try {
    await m.start()
    for (const [i, s] of steps.entries()) {
      const at = `step ${i} ${JSON.stringify(s)}`
      await m.step(s)
      m.check(at)
      if (s.t !== "known" && s.t !== "replace") continue
      await m.answerLate()
      m.check(`${at}, late answers`)
    }
  } finally {
    m.h.reads.stop()
    m.h.core.close("disposed")
    restore()
    vi.clearAllTimers()
  }
}

// Ваду #950 показує в середньому одна послідовність зі ста п'ятдесяти: менше
// прогонів лишало б випадковий пошук зеленим на ній.
const RUNS = 1000
const BUDGET_MS = budgetFor(30_000, RUNS)
/** The seed of the jitter and of the ids of a run. */
let randomSeed: boolean | number = true
/** One property of this file; the randomness inside its runs follows its seed. */
const liftRun = (name: string, seed: number) => {
  const params = propertyRun(name, { seed, runs: RUNS })
  randomSeed = innerSeed(params, true)
  return { ...params, ...interruptWithin(BUDGET_MS) }
}
const property = () =>
  fc.asyncProperty(fc.array(STEP, { maxLength: 12, size: "max" }), (steps) =>
    modelRun(run(steps))
  )

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
// Прогін, перерваний межею часу, закриває ядро й таймери ще в своєму тесті.
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

describe("the denied pair with the root create exception", () => {
  // Пошук судить ту саму властивість закріпленим близнюком нижче.
  it.skipIf(searching)(
    "holds no row of a denied pair read before the last barrier",
    async () => {
      await fc.assert(property(), {
        ...liftRun("rights-lift", 2),
      })
    },
    BUDGET_MS
  )

  it(
    "holds it over the pinned seed, where a known lift meets a row of another denied pair and a read from the window",
    async () => {
      seen.liftsOverOtherPair = 0
      seen.readsAcrossLift = 0
      await fc.assert(property(), {
        ...liftRun("rights-lift judged", 950),
      })
      if (searching) return
      expect(seen.liftsOverOtherPair).toBeGreaterThan(0)
      expect(seen.readsAcrossLift).toBeGreaterThan(0)
    },
    BUDGET_MS
  )
})

describe("a lagging read started after the barrier (#954)", () => {
  /** Знімок забороняє T, потім відстала репліка віддає її рядок. */
  async function laggingRead() {
    const m = model()
    await m.start()
    await m.step({ t: "replace", grantsT: false, grantsRoots: false })
    await m.step({ t: "read", root: false, lags: true, late: false })
    return m.deniedStored()
  }

  it("the answer brings one row of the denied pair", async () => {
    expect(await laggingRead()).toMatchObject([[key(1), { scope: T }]])
  })

  // Вхід «запис результату читання» закриває #954; тоді це звичайний тест, а
  // виняток читання після бар'єра в інваріанті моделі зникає. Разом з ним
  // зникають тест вище й лічильник `liftsOverOtherPair`: рядок забороненої
  // пари потрапляє в сховище лише через таке читання.
  it.fails("divergence 20 (Р23): the store does not take the row", async () => {
    expect(await laggingRead()).toEqual([])
  })
})
