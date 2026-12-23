import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DefectFlag } from "../defects"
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
 * вікні.
 *
 * Заборону модель рахує зі своїх кроків — списку виданих скоупів і вікон, — а
 * не питає в ядра.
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
  /**
   * Читання з вікна, відповідь після зняття на `known`, рядків пари в
   * сховищі не було: надгробка пари немає, відкидає лише бар'єр.
   */
  readsAcrossLift: 0,
}

/** Ядро, фейковий сервер і стан моделі одного прогону. */
function model(defects: readonly DefectFlag[] = []) {
  const h = setup({
    rightsSnapshot: true,
    objects: [taskR, orgRoot],
    // Власний запис фейк відповідає лише з епохою версій.
    epoch: "e".repeat(64),
    // Утримані читання не забирають місця в перечитувань і частини прав.
    limits: { readParallel: 100 },
  })
  const { fake, core } = h
  for (const flag of defects) h.inspect.defects.add(flag)
  const roots: string[] = []
  const open = new Set<string>()
  let granted: readonly string[] = [T]
  /** Рядки моделі та їхні пари. */
  const rows = new Map<string, { object: string; scope: string }>()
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
    rows.set(root, { object: ORG, scope: root })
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
    rows.set(k, { object: TASK, scope })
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
      const { rows: tasks } = coreInternals(core).objects.get(TASK)!
      const held = new Set([...tasks.keys()].map((k) => rows.get(k)!.scope))
      seen.readsAcrossLift += late.filter(
        ({ scope }) => open.has(scope) && !held.has(scope)
      ).length
    }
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

  /** Інваріант: рядка забороненої пари в сховищі немає, хоч би коли читали. */
  const check = (at: string) => expect(deniedStored(), at).toEqual([])

  return { h, start, step, answerLate, check, deniedStored }
}

/** Прогін закриває ядро й таймери й тоді, коли впав. */
async function run(
  steps: readonly Step[],
  defects: readonly DefectFlag[] = []
) {
  const restore = pinRandomness(randomSeed)
  const m = model(defects)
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
    "holds no row of a denied pair",
    async () => {
      await fc.assert(property(), {
        ...liftRun("rights-lift", 2),
      })
    },
    BUDGET_MS
  )

  it(
    "holds it over the pinned seed, where a known lift meets a read from the window",
    async () => {
      seen.readsAcrossLift = 0
      await fc.assert(property(), {
        ...liftRun("rights-lift judged", 950),
      })
      if (searching) return
      expect(seen.readsAcrossLift).toBeGreaterThan(0)
    },
    BUDGET_MS
  )
})

// Дефект проходу заміни (`defects.ts`, `rights-pass-by-diff`): прохід прибирає
// лише пари, які дозволяв попередній знімок. Живий рядок пари, забороненої й
// тоді, дає тільки вікно кореня: відсталої репліки сховище вже не пише, тож
// велика модель (`model-self-check.test.ts`) дефекту не досягає.
it("turns red with the rights defect rights-pass-by-diff: the lifted root stays", async () => {
  const steps: readonly Step[] = [{ t: "create" }, { t: "known" }]
  const stored = async (defects: readonly DefectFlag[]) => {
    const m = model(defects)
    await m.start()
    for (const s of steps) await m.step(s)
    return m.deniedStored().map(([, { object }]) => object)
  }
  expect(await stored(["rights-pass-by-diff"])).toEqual([ORG])
  await expect(run(steps, ["rights-pass-by-diff"])).rejects.toThrow(
    /step 1 \{"t":"known"\}/
  )
  // Контроль: без дефекту та сама послідовність зелена.
  expect(await stored([])).toEqual([])
  await run(steps)
})

describe("a lagging read started after the barrier (#954)", () => {
  // Знімок забороняє T, потім відстала репліка віддає її рядок.
  it("divergence 20 (Р23): the store does not take the row", async () => {
    const m = model()
    await m.start()
    await m.step({ t: "replace", grantsT: false, grantsRoots: false })
    const tasks = coreInternals(m.h.core).objects.get(TASK)!.rows
    const put = vi.spyOn(tasks, "put")
    await m.step({ t: "read", root: false, lags: true, late: false })
    // Репліка рядок справді віддала: відкинуло його сховище.
    expect(put.mock.results.map(({ value }) => value)).toEqual([
      { result: "rejected", reason: "denied" },
    ])
    expect(m.deniedStored()).toEqual([])
  })
})
