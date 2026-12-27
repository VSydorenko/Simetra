import { afterEach, describe, expect, it } from "vitest"
import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import type { CatalogEntry, CommandError } from "simetra/model"
import { createFormController } from "simetra/ui/model"
import {
  TASK,
  key,
  settle,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { live, snapshot } from "./form-ports"
import {
  EMPTY,
  LOST,
  SCOPE,
  opened as openedOver,
  type,
  type Opened,
} from "./new-record-ports"

/*
 * Дату документа послано днем, а назад приходить момент. Втрата тут мовчазна:
 * визнати стертий час «тим самим» означає лишити документові час, якого людина
 * вже не хоче. Пояс проєкту — Київ, а день моменту в UTC — попередній.
 */

const DAY = "2026-12-25"
/** 00:30 of the day in Kyiv. */
const MOMENT = "2026-12-24T22:30:00.123456Z"
/** 10:00 of the day in Kyiv. */
const TEN = "2026-12-25T08:00:00.000000Z"

const EXISTS: CommandError = {
  code: "command.conflict",
  reason: "exists",
  fate: "not_applied",
}

const documentEntry = (autotime = true): CatalogEntry => {
  const entry = catalogEntry()
  return {
    ...entry,
    attributes: [
      ...entry.attributes,
      catalogEntryAttribute({
        name: "date",
        column: "date",
        type: "DateTime",
        update: true,
        ...(autotime ? { autotime: true as const } : {}),
      }),
    ],
  }
}

const opened = (defaults: Record<string, unknown> = {}, autotime = true) =>
  openedOver(documentEntry(autotime), { status: "Open", ...defaults })

const row = (values: Record<string, unknown>) =>
  snapshot(live(1, { status: "Open", org: SCOPE, notes: null, ...values }))

/** An attempt of unknown fate; its row is not there yet, so the form is new again. */
async function lost(o: Opened) {
  o.form.save()
  await o.writer.attempts.at(-1)!.refuse("unknown", LOST)
}

/** The second attempt learns that the row exists, and the form reads it. */
async function foundAfterSecond(o: Opened, date: string) {
  o.form.save()
  await o.writer.attempts.at(-1)!.refuse("conflict", EXISTS)
  await o.read("read", row({ date }))
}

const clean = { stage: "existing", state: "idle", edited: new Set() }

describe("новий запис: послано день, у рядку — момент", () => {
  it("відповідь прийшла: поле чисте й показує момент", async () => {
    const o = opened()
    type(o.form, "date", DAY)
    o.form.save()
    await o.writer.attempts[0]!.succeed(1)
    // Доки рядка не прочитано, стоїть послане.
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      unsent: false,
      values: { date: DAY },
    })
    await o.read("read", row({ date: MOMENT }))
    expect(o.form.getState()).toMatchObject({
      ...clean,
      values: { date: MOMENT },
      canSave: false,
    })
  })

  it.each([
    ["набрано", {}, true],
    ["типове значення", { date: DAY }, false],
  ])(
    "відповідь загублено, дату не міняли (%s): правлене поруч — різниця, дата — ні",
    async (_, defaults, typed) => {
      const o = opened(defaults)
      if (typed) type(o.form, "date", DAY)
      await lost(o)
      type(o.form, "notes", "later")
      await o.read("read", row({ date: MOMENT }))
      expect(o.form.getState()).toMatchObject({
        stage: "existing",
        state: "conflict",
        edited: new Set(["notes"]),
        values: { date: MOMENT, notes: "later" },
      })
    }
  )

  it("обидві спроби несли той самий день: форма чиста, повтору запису немає", async () => {
    const o = opened()
    type(o.form, "date", DAY)
    await lost(o)
    await o.read("read", EMPTY)
    await foundAfterSecond(o, MOMENT)
    expect(o.form.getState()).toMatchObject({
      ...clean,
      values: { date: MOMENT },
      canSave: false,
    })
    expect(o.writer.attempts).toHaveLength(2)
  })

  it("стерта дата не їде в записі: день вибере сервер", async () => {
    const o = opened({ date: DAY })
    type(o.form, "date", null)
    o.form.save()
    expect(o.contents[0]!.values).not.toHaveProperty("date")
  })

  it("стерта дата, відповідь загублено: рядок із моментом — не різниця", async () => {
    const o = opened({ date: DAY })
    type(o.form, "date", null)
    await lost(o)
    await o.read("read", EMPTY)
    await foundAfterSecond(o, MOMENT)
    expect(o.form.getState()).toMatchObject({
      ...clean,
      values: { date: MOMENT },
    })
  })

  it("послано день, відповідь загублено, дату стерто: стирання лишається правкою", async () => {
    const o = opened()
    type(o.form, "date", DAY)
    await lost(o)
    type(o.form, "date", null)
    await o.read("read", EMPTY)
    await foundAfterSecond(o, MOMENT)
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      edited: new Set(["date"]),
      values: { date: null },
    })
  })

  const kept = {
    stage: "existing",
    state: "conflict",
    edited: new Set(["date"]),
    values: { date: DAY },
  }

  it("послано 10:00, відповідь загублено, час стерто: у рядку 10:00 — правка лишається", async () => {
    const o = opened()
    type(o.form, "date", TEN)
    await lost(o)
    type(o.form, "date", DAY)
    await o.read("read", row({ date: TEN }))
    expect(o.form.getState()).toMatchObject({
      ...kept,
      shown: { values: { date: TEN } },
    })
  })

  it("те саме, а стертий час уже послано другою спробою: рядок — від першої, правка лишається", async () => {
    const o = opened()
    type(o.form, "date", TEN)
    await lost(o)
    await o.read("read", EMPTY)
    type(o.form, "date", DAY)
    await foundAfterSecond(o, TEN)
    expect(o.form.getState()).toMatchObject(kept)
  })

  it("послано день, а поки наслідок невідомий, час набрано і стерто: правка лишається", async () => {
    const o = opened()
    type(o.form, "date", DAY)
    await lost(o)
    type(o.form, "date", TEN)
    type(o.form, "date", DAY)
    await o.read("read", row({ date: MOMENT }))
    expect(o.form.getState()).toMatchObject(kept)
  })

  it.each([
    ["момент іншого дня", MOMENT.replace("24T22", "25T22"), true],
    ["дата без ознаки каталогу", MOMENT, false],
  ])("%s — різниця", async (_, date, autotime) => {
    const o = opened({}, autotime)
    type(o.form, "date", DAY)
    await lost(o)
    await o.read("read", EMPTY)
    await foundAfterSecond(o, date)
    expect(o.form.getState()).toMatchObject(kept)
  })
})

describe("збережений документ над справжнім ядром", () => {
  const K = key(1)
  const runtimes: DataRuntime[] = []
  const releases: (() => void)[] = []
  afterEach(() => {
    for (const release of releases.splice(0)) release()
    for (const runtime of runtimes.splice(0)) runtime.dispose()
  })

  async function stored() {
    const objects = [documentEntry()]
    const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
    fake.momentOf = () => MOMENT
    fake.insert(TASK, { ...taskValues(1), date: TEN })
    const { runtime, wire } = createTestRuntime({
      fake,
      catalog: { ...testCatalog(objects), timezone: "Europe/Kyiv" },
    })
    runtimes.push(runtime)
    const writer = writerOf(runtime)
    const form = createFormController({
      entry: objects[0]!,
      reader: cardReader(runtime, { object: TASK, id: K }),
      writer: {
        update: (content, base) =>
          writer.perform(TASK, "update", { key: K, ...base }, content),
      },
    })
    releases.push(form.subscribe(() => {}))
    await settle()
    expect(form.getState().values.date).toBe(TEN)
    return {
      fake,
      form,
      writer,
      runs: () =>
        wire.calls.filter(({ request }) => request.type === "run").length,
      server: () => fake.row(TASK, K)!.values.date,
    }
  }

  it("стерто час, день той самий: запис іде, час новий, поле чисте", async () => {
    const o = await stored()
    type(o.form, "date", DAY)
    expect(o.form.save()).toBe(true)
    await settle()
    expect(o.runs()).toBe(1)
    expect(o.server()).toBe(MOMENT)
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(),
      values: { date: MOMENT },
      canSave: false,
    })
  })

  it("чужа зміна часу того самого дня: конфлікт показує свій день і чужий момент", async () => {
    const o = await stored()
    type(o.form, "date", DAY)
    const theirs = TEN.replace("T08", "T09")
    o.fake.edit(TASK, K, { date: theirs })
    o.form.save()
    await settle()
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      serverRead: true,
      values: { date: DAY },
      shown: { values: { date: theirs } },
    })
    expect(o.server()).toBe(theirs)
  })

  it("правка над днем, що летить, іде за поясом проєкту з каталогу", async () => {
    const o = await stored()
    const { version } = o.fake.row(TASK, K)!
    const base = { expectedVersion: version }
    const first = o.writer.update(
      TASK,
      K,
      { date: DAY },
      { ...base, baseValues: { date: TEN } }
    )
    const second = o.writer.update(
      TASK,
      K,
      { date: TEN },
      { ...base, baseValues: { date: DAY } }
    )
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await second.settled).toMatchObject({ ok: true })
    expect(o.server()).toBe(TEN)
  })
})
