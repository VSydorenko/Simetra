import { afterEach, describe, expect, it } from "vitest"
import {
  cardReader,
  writerOf,
  type DataRuntime,
  type RowView,
} from "simetra/data"
import { createFormController, type FormController } from "simetra/ui/model"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
} from "../../../data/store/__tests__/core-support"
import { failedWrite } from "../../../data/__tests__/support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"

// Контролер над справжнім ядром: обидва порти зібрано лише з публічного входу
// `simetra/data`, як у чужому екрані. Оракул — `run` на дроті й рядок сервера.

const K = key(1)
// Власний запис відповідає лише сервер з епохою версій.
const EPOCH = "e".repeat(64)
const runtimes: DataRuntime[] = []
const releases: (() => void)[] = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

/** Порти екрана, який бере лише публічні входи. */
function formOf(runtime: DataRuntime): FormController {
  const writer = writerOf(runtime)
  return createFormController({
    reader: cardReader(runtime, { object: TASK, id: K }),
    writer: { update: (values, base) => writer.update(TASK, K, values, base) },
  })
}

async function opened(forms = 1) {
  const objects = OBJECTS.map((o) => ({ ...o, rights: catalogRights() }))
  const fake = createFakeSource({ objects, epoch: EPOCH })
  seed(fake, 1, 1)
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  const open = () => {
    const form = formOf(made.runtime)
    releases.push(form.subscribe(() => {}))
    return form
  }
  const all = Array.from({ length: forms }, open)
  await settle()
  for (const form of all)
    expect(form.getState().values).toMatchObject({ title: "t1" })
  return {
    fake,
    forms: all,
    form: all[0]!,
    wire: made.wire,
    runtime: made.runtime,
    events: serverEvents(made.runtime),
    runs: () =>
      made.wire.calls.filter(({ request }) => request.type === "run").length,
    server: () => fake.row(TASK, K)!.values as Record<string, unknown>,
  }
}

const type = (form: FormController, field: string, value: unknown) =>
  expect(form.getState().change([{ field, value }])).toEqual(["ok"])

const versionOf = (row: RowView | undefined) =>
  row !== undefined && "version" in row ? row.version : undefined

describe("контролер форми над ядром", () => {
  it("зберігає правки одним записом, і форма показує рядок сервера", async () => {
    const o = await opened()
    type(o.form, "title", "mine")
    expect(o.form.atRisk()).toBe("unsaved")
    expect(o.form.save()).toBe(true)
    expect(o.form.atRisk()).toBe("saving")
    await settle()
    expect(o.runs()).toBe(1)
    expect(o.server()).toMatchObject({ title: "mine" })
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(),
      values: { title: "mine" },
    })
    expect(o.form.atRisk()).toBe("nothing")
  })

  it("два контролери одного рядка: друге збереження — conflict, перша правка ціла; перенесення не пише, далі рівно один запис", async () => {
    const o = await opened(2)
    const [a, b] = o.forms as [FormController, FormController]
    type(a, "title", "from a")
    type(b, "notes", "from b")
    a.save()
    await settle()
    expect(o.server()).toMatchObject({ title: "from a" })
    b.save()
    await settle()
    expect(o.server()).toMatchObject({ title: "from a", notes: "body 1" })
    expect(b.getState()).toMatchObject({
      state: "conflict",
      serverRead: true,
      values: { title: "from a", notes: "from b" },
    })
    const runs = o.runs()
    expect(b.getState().transfer?.()).toBe(true)
    await settle()
    expect(o.runs()).toBe(runs)
    expect(b.getState()).toMatchObject({
      state: "idle",
      base: { version: versionOf(b.getState().shown) },
      values: { notes: "from b" },
    })
    b.save()
    await settle()
    expect(o.runs()).toBe(runs + 1)
    expect(o.server()).toMatchObject({ title: "from a", notes: "from b" })
    expect(b.getState().state).toBe("idle")
  })

  it("зміна зі стану v1 після приходу v2: збереження дає conflict, на сервері чуже значення", async () => {
    const o = await opened()
    const seen = o.form.getState()
    await o.events.foreignChange(TASK, K, { title: "theirs" })
    await settle()
    expect(o.form.getState().values).toMatchObject({ title: "theirs" })
    expect(seen.change([{ field: "title", value: "mine" }])).toEqual(["ok"])
    o.form.save()
    await settle()
    expect(o.form.getState().state).toBe("conflict")
    expect(o.server()).toMatchObject({ title: "theirs" })
  })

  it("відмова й нове збереження: поточні значення, відмови в журналі не лишилось", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    o.form.save()
    await settle()
    expect(o.form.getState()).toMatchObject({ state: "failed" })
    expect(o.form.getState().retry).toBeUndefined()
    type(o.form, "notes", "second")
    o.form.save()
    await settle()
    expect(o.server()).toMatchObject({ title: "first", notes: "second" })
    const { shown } = o.form.getState()
    expect(shown).toMatchObject({ state: "synced" })
    expect(shown).not.toHaveProperty("mutation")
  })

  it("права звужено: значень немає, правка ціла; закритий рантайм правку скидає", async () => {
    const o = await opened()
    type(o.form, "title", "mine")
    await o.events.rightsNarrowed({ hold: true })
    await settle()
    expect(o.form.getState()).toMatchObject({ state: "hidden", values: {} })
    expect(o.form.atRisk()).toBe("unsaved")
    o.runtime.dispose()
    expect(o.form.getState()).toMatchObject({
      state: "purged",
      values: {},
      edited: new Set(),
    })
    expect(o.form.atRisk()).toBe("nothing")
  })
})
