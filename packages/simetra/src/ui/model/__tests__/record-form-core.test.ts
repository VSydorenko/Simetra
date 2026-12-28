import fc from "fast-check"
import type { ResultHandle } from "../../../data/store/subsets"
import type { ServerPort } from "../../../data/store/source"
import { createRecordForm, type RecordFormController } from "simetra/ui/model"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { settle, setup } from "../../../data/store/__tests__/core-support"
import { fixedRun } from "../../../../test/property-run"
import { NOVEMBER, PRICES, S, type Values } from "./record-form.support"

/*
 * Форма запису над справжнім ядром T4 і фейковим сервером: випадкові правки,
 * чужі зміни між будь-якими кроками й відповіді, загублені до запису й після
 * нього. Судить стан бази до і після кожного `run`, а не дії форми.
 */

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const REGISTER = "InformationRegister.Rates"
const FIELDS = ["price", "note"] as const
type Goods = "tea" | "ham"

const goods = fc.constantFrom("tea" as Goods, "tea", "ham")
// Мала абетка: чуже значення часто збігається зі своїм.
const field = fc.oneof(
  fc.record({
    name: fc.constant("price"),
    value: fc.constantFrom("1.00", "2.00", "3.00"),
  }),
  fc.record({
    name: fc.constant("note"),
    value: fc.constantFrom("a", "b", "c"),
  })
)
const foreign = fc.record({
  goods,
  field,
  how: fc.constantFrom("set", "set", "delete"),
})
type Foreign = typeof foreign extends fc.Arbitrary<infer T> ? T : never

const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ do: fc.constant("type"), field }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("goods"), goods }) },
  {
    weight: 5,
    arbitrary: fc.record({
      // «press» — головна кнопка стану: «Лишити моє», коли вона є, інакше «Зберегти».
      do: fc.constantFrom("press", "press", "press", "press", "remove"),
      lost: fc.constantFrom("no", "no", "before", "after"),
      // Чужа зміна між записом і перечитуванням.
      then: fc.option(foreign, { freq: 3, nil: undefined }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("takeTheirs") }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant("foreign"), foreign }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("stay") }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("refresh") }) }
)
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never

/** «Не видаляти» над набраним: випадково ці чотири кроки поспіль не стають. */
const refusedRemoval = fc
  .record({ typed: field, theirs: field })
  .map(({ typed, theirs }): Step[] => [
    { do: "type", field: typed },
    {
      ...{ do: "foreign" as const },
      foreign: { goods: "tea", field: theirs, how: "set" },
    },
    { do: "remove", lost: "no", then: undefined },
    { do: "stay" },
  ])
const steps = fc
  .array(
    fc.oneof(
      { weight: 15, arbitrary: step.map((one): Step[] => [one]) },
      { weight: 1, arbitrary: refusedRemoval }
    ),
    { minLength: 4, maxLength: 14 }
  )
  .map((parts) => parts.flat())

const reached: Record<string, number> = {}

async function play(isNew: boolean, steps: readonly Step[]) {
  const row = (at: string, over: Values = {}): Values => ({
    ...{ org: S, goods: at, period: NOVEMBER, price: "1.00", note: "a" },
    ...over,
  })
  const plan: { lost: string; then: Foreign | undefined } = {
    ...{ lost: "no", then: undefined },
  }
  /** Що людина бачила в мить натискання й що ввела сама. */
  let shown: readonly Values[] = []
  let typed = new Map<string, unknown>()
  let isOwnPossible = false
  let isApplied = false
  /** Порушення `run`: кинуте звідти ядро мало б за втрачену відповідь. */
  const wrong: string[] = []
  let isKeyed = false

  const rows = () => h.fake.registerRows(REGISTER, "records")
  const at = (all: readonly Values[], place: string) =>
    all.find((one) => one.goods === place)
  function meddle({ goods, field, how }: Foreign) {
    const others = rows().filter((one) => one.goods !== goods)
    const next = { ...row(goods), ...at(rows(), goods) }
    h.fake.setRegisterRows(
      REGISTER,
      "records",
      how === "delete"
        ? others
        : [...others, { ...next, [field.name]: field.value }]
    )
  }

  /** Жодного запису поверх значення, якого людина не бачила чи не вводила. */
  function judgeRun(before: readonly Values[], after: readonly Values[]) {
    const wasSeen = (name: string, value: unknown) =>
      shown.some((one) => one[name] === value)
    const gone = before.find(
      (one) => at(after, one.goods as Goods) === undefined
    )
    if (gone !== undefined)
      for (const name of FIELDS)
        if (!wasSeen(name, gone[name])) wrong.push(`erased ${name}`)
    for (const now of after) {
      const was = at(before, now.goods as Goods) ?? gone
      if (was === undefined) continue
      for (const name of FIELDS) {
        if (was[name] === now[name]) continue
        if (!wasSeen(name, was[name])) wrong.push(`overwrote ${name}`)
        if (typed.get(name) !== now[name]) wrong.push(`not entered ${name}`)
      }
    }
  }

  const h = setup({
    ...{ epoch: "e".repeat(64), registers: [PRICES], now: () => Date.now() },
    server: (fake): ServerPort => ({
      ...fake.server,
      async run(request) {
        const { lost, then } = plan
        const before = rows()
        if (lost === "before") {
          if (then !== undefined) meddle(then)
          throw new Error("lost")
        }
        const result = await fake.server.run(request)
        if (JSON.stringify(before) !== JSON.stringify(rows())) {
          isOwnPossible = true
          isApplied = true
          judgeRun(before, rows())
        }
        if (then !== undefined) meddle(then)
        if (lost === "after") throw new Error("lost")
        return result
      },
    }),
  })
  h.fake.setRegisterRows(REGISTER, "records", isNew ? [] : [row("tea")])

  const form: RecordFormController = createRecordForm({
    register: PRICES,
    target: isNew
      ? { initial: { org: S, goods: "tea", period: NOVEMBER, note: "a" } }
      : { key: { org: S, goods: "tea", period: NOVEMBER } },
    rights: { read: true, write: true },
    write: (operations) => {
      isKeyed = operations.length > 1 || operations[0]?.expected?.length === 0
      return h.core.writeRecords(REGISTER, operations)
    },
    periodStart: (moment) => moment.replace(".000000", ""),
  })

  // Хост: вигляд на кожен ключ, кожен знімок — у форму.
  const views = new Map<string, ResultHandle>()
  function host() {
    for (const key of form.getState().reads) {
      const place = String(key.goods)
      if (views.has(place)) continue
      const view = h.core.result({
        ...{ kind: "result", object: REGISTER, source: "records" },
        where: {
          and: Object.entries(key).map(([attribute, value]) => ({
            ...{ attribute, op: "eq" as const },
            value: value as string,
          })),
        },
      })
      views.set(place, view)
      view.subscribe(() => form.read(key, view.getSnapshot()))
    }
  }
  let reads = form.getState().reads
  form.subscribe(() => {
    host()
    const now = form.getState().reads
    if (now === reads) return
    reads = now
    for (const key of now)
      form.read(key, views.get(String(key.goods))!.getSnapshot())
  })
  host()
  await settle()

  for (const one of steps) {
    const now = form.getState()
    if ("field" in one) {
      if (form.change(one.field.name, one.field.value))
        typed.set(one.field.name, one.field.value)
    } else if ("goods" in one) {
      if (form.change("goods", one.goods)) typed.set("goods", one.goods)
    } else if ("foreign" in one) meddle(one.foreign)
    else if (one.do === "refresh")
      for (const view of views.values()) view.refresh()
    else if (one.do === "stay") {
      if ("keepRecord" in now && now.keepRecord?.() && typed.size > 0)
        reached.kept = (reached.kept ?? 0) + 1
    } else if (one.do === "takeTheirs") {
      if ("takeTheirs" in now && now.takeTheirs?.()) typed = new Map()
    } else if ("lost" in one) {
      Object.assign(plan, { lost: one.lost, then: one.then })
      isApplied = false
      shown = [now.seen, "server" in now ? now.server : undefined].filter(
        (value) => value !== undefined
      )
      if (one.lost !== "no" && one.do !== "remove") isOwnPossible = true
      if (one.do === "remove") now.remove?.()
      else if ("keepMine" in now) now.keepMine?.()
      else {
        // Повернуте до показаного — не правка.
        const base: Values = now.seen ?? { note: "a" }
        if (now.canSave)
          for (const [name, value] of typed)
            if (base[name] === value) typed.delete(name)
        form.save()
      }
    }
    await settle()

    expect(wrong).toEqual([])
    const { state, values } = form.getState()
    reached[state] = (reached[state] ?? 0) + 1
    expect(state).not.toBe("writing")
    if (state === "written" && isKeyed)
      expect(isOwnPossible, "written without a write").toBe(true)
    // Записане й ніким не змінене відтоді — «записано» й без відповіді.
    if ("lost" in one && isApplied && one.then === undefined)
      expect(["written", "deleted"]).toContain(state)
    if (["written", "deleted"].includes(state)) break
    // Набране лишається, доки людина сама від нього не відмовиться.
    for (const [name, value] of typed)
      expect(values[name], `lost input ${name}`).toBe(value)
  }
  h.core.close("disposed")
}

it("never writes over a value nobody saw and never loses the input", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), steps, play),
    fixedRun(1508, 400)
  )
  const states = "editing written deleted foreign keyTaken gone kept".split(" ")
  for (const state of states)
    expect(reached[state], state).toBeGreaterThanOrEqual(10)
}, 20_000)
