import { afterEach, describe, expect, it } from "vitest"
import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import { createFormController } from "simetra/ui/model"
import { TASK, key, settle } from "../../../data/store/__tests__/core-support"
import {
  NEW_OBJECTS,
  OLD_OBJECTS,
  knownTask,
} from "../../../data/store/__tests__/unknown-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"

// Сервер з новим каталогом, клієнт зі старим (#1467): інший клієнт записав
// значення, якого цей не знає. Втрата тут мовчазна, тож оракул — рядок
// сервера й лічильник `run`, а не лише стан форми.

const K = key(1)
const EPOCH = "e".repeat(64)
const runtimes: DataRuntime[] = []
const releases: (() => void)[] = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

async function opened() {
  const fake = createFakeSource({ objects: NEW_OBJECTS, epoch: EPOCH })
  fake.insert(TASK, knownTask(1))
  const { runtime, wire } = createTestRuntime({
    fake,
    catalog: testCatalog(OLD_OBJECTS),
  })
  runtimes.push(runtime)
  const writer = writerOf(runtime)
  const reader = cardReader(runtime, { object: TASK, id: K })
  const form = createFormController({
    entry: OLD_OBJECTS[0]!,
    reader,
    writer: {
      update: (content, base) =>
        writer.perform(TASK, "update", { key: K, ...base }, content),
    },
  })
  releases.push(form.subscribe(() => {}))
  await settle()
  expect(form.getState().values).toMatchObject({ status: "Open", title: "t1" })
  return {
    fake,
    form,
    reader,
    writer,
    runs: () =>
      wire.calls.filter(({ request }) => request.type === "run").length,
    server: () => fake.row(TASK, K)!.values as Record<string, unknown>,
  }
}

type Opened = Awaited<ReturnType<typeof opened>>

/** The user picks B over the known A; meanwhile another client writes Z. */
async function conflicted(o: Opened) {
  const [answer] = o.form
    .getState()
    .change([{ field: "status", value: "Closed" }])
  expect(answer).toBe("ok")
  o.fake.edit(TASK, K, { status: "Fresh" })
  o.form.save()
  await settle()
  expect(o.form.getState()).toMatchObject({
    state: "conflict",
    serverRead: true,
    values: { status: "Closed" },
  })
}

describe("форма над значенням, якого каталог клієнта не знає", () => {
  it("«Перенести» недоступне, показане серверне — невідоме, а чуже значення ціле", async () => {
    const o = await opened()
    await conflicted(o)
    const runs = o.runs()
    const state = o.form.getState()
    expect(state.shown!.values).toHaveProperty("status", undefined)
    expect(state.serverUnknown).toEqual(new Set(["status"]))
    expect(state.transfer).toBeUndefined()
    expect(state.canSave).toBe(false)
    expect(o.form.save()).toBe(false)
    await settle()
    expect(o.runs()).toBe(runs)
    expect(o.server()).toMatchObject({ status: "Fresh" })
  })

  it("«Відкинути всі мої зміни» лишає поле закритим, а сусіднє править і зберігає", async () => {
    const o = await opened()
    await conflicted(o)
    expect(o.form.getState().cancel?.()).toBe(true)
    await settle()
    expect(
      o.form.getState().change([
        { field: "status", value: "Closed" },
        { field: "title", value: "mine" },
      ])
    ).toEqual(["stale-client", "ok"])
    expect(o.form.save()).toBe(true)
    await settle()
    expect(o.form.getState().state).toBe("idle")
    expect(o.server()).toMatchObject({ status: "Fresh", title: "mine" })
  })

  it("«Перенести» питає кожне змінене поле: одне невідоме серед відомих закриває його", async () => {
    const o = await opened()
    o.form.getState().change([
      { field: "title", value: "mine" },
      { field: "status", value: "Closed" },
    ])
    o.fake.edit(TASK, K, { status: "Fresh" })
    o.form.save()
    await settle()
    const { fieldWritable, writable } = o.reader.getSnapshot()
    expect(o.form.getState().state).toBe("conflict")
    expect(writable).toBe("ok")
    expect(fieldWritable("title")).toBe("ok")
    expect(fieldWritable("status")).toBe("stale-client")
    expect(o.form.getState().serverUnknown).toEqual(new Set(["status"]))
    expect(o.form.getState().transfer).toBeUndefined()
  })

  it("збереження зі старою базою значень — conflict без run", async () => {
    const o = await opened()
    const { version, versionEpoch } = o.reader.getSnapshot()
    o.fake.edit(TASK, K, { status: "Fresh" })
    o.reader.refresh()
    await settle()
    const m = o.writer.update(
      TASK,
      K,
      { status: "Closed" },
      {
        expectedVersion: version!,
        ...(versionEpoch === undefined ? {} : { versionEpoch }),
        baseValues: { status: "Open" },
      }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", fate: "not_applied" },
    })
    expect(o.runs()).toBe(0)
    expect(o.server()).toMatchObject({ status: "Fresh" })
  })
})
