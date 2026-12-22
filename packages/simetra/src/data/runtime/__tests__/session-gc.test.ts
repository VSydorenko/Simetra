import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { expect, it, vi } from "vitest"
import type { ViewHandle, ViewSpec } from "../../store/types"
import {
  OBJECTS,
  ORG,
  S,
  TASK,
  key,
  seed,
} from "../../store/__tests__/core-support"
import { createFakeSource } from "../../store/testing/fake-source"
import { serverTransport } from "../../store/testing/server-transport"
import { clientCatalog, SUBJECT } from "../../__tests__/support"
import { runtimeHandleOf } from "../handle"
import { createDataRuntime, type DataRuntime } from "../runtime"

/*
 * Після `dispose()` ніщо в продукті не тримає рантайму і його ядра: сервер
 * створює рантайм на кожен запит, тож посилання рівня модуля — це витік
 * пам'яті процесу. Рантайм — через публічний `createDataRuntime`: `setup` з
 * `core-support` кладе збирач читань у `Map` модуля до `afterEach` і сам
 * тримав би ядро. Таймери справжні: підроблений годинник тримає колбеки сам.
 */

setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc") as () => void

// Запас для завантаженої машини CI: типова межа `waitFor` — 1 с.
const WAIT = { timeout: 10_000 }
/** Транспорти, які переживають свій рантайм. */
const NETWORK: unknown[] = []

const card: ViewSpec = { kind: "card", object: TASK, key: key(1) }
const list: ViewSpec = { kind: "keys", object: TASK, keys: [key(1), key(2)] }
const lines: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: key(1),
  section: "lines",
}
const orgCard: ViewSpec = { kind: "card", object: ORG, key: S }

function open() {
  const fake = createFakeSource({ objects: OBJECTS })
  fake.insert(ORG, { ref: S })
  seed(fake, 1, 3)
  fake.setLines(TASK, key(1), "lines", [
    { ref: key(901), qty: 5, lineNumber: 1 },
  ])
  const wire = serverTransport(fake)
  const runtime = createDataRuntime({
    catalog: { ...clientCatalog(), rightsSnapshot: true, objects: OBJECTS },
    transport: wire.transport,
    subject: SUBJECT,
    log: () => {},
  })
  const { core, writer } = runtimeHandleOf(runtime)
  const watch = (specs: readonly ViewSpec[]) =>
    specs.map((spec) => {
      const view = core.view(spec)
      view.subscribe(() => {})
      return view
    })
  return { runtime, writer, wire, watch }
}

const ready = (views: readonly ViewHandle[]) =>
  vi.waitFor(() => {
    expect(views.map((v) => v.getSnapshot().status)).toEqual(
      views.map(() => "ready")
    )
  }, WAIT)

async function loadedOnServer() {
  const { runtime, watch } = open()
  await ready(watch([card, list, lines, orgCard]))
  const snapshot = runtime.dehydrate()
  runtime.dispose()
  return { runtime, snapshot }
}

const cases: Record<string, () => Promise<DataRuntime>> = {
  "server: views, dehydrate, dispose": async () =>
    (await loadedOnServer()).runtime,

  // Транспорт живе довше за рантайм, як мережа застосунку: доки запит не
  // отримав відповіді, він тримає й закрите ядро (відоме обмеження).
  "server: dispose with reads in flight, answered later": async () => {
    const { runtime, wire, watch } = open()
    NETWORK.push(wire)
    wire.hold = true
    const views = watch([card, list])
    await vi.waitFor(() => expect(wire.calls).not.toHaveLength(0), WAIT)
    expect(views.map((v) => v.getSnapshot().status)).not.toContain("ready")
    runtime.dispose()
    wire.release()
    return runtime
  },

  "client: hydrate, write, dispose": async () => {
    const { snapshot } = await loadedOnServer()
    const { runtime, writer, wire, watch } = open()
    runtime.hydrate(JSON.parse(JSON.stringify(snapshot)) as typeof snapshot)
    const views = watch([card])
    expect(views[0]!.getSnapshot().status).toBe("ready")
    runtime.endHydration()
    await writer.update(TASK, key(1), { title: "x" }, { expectedVersion: 1 })
    expect(wire.calls.map((c) => c.request.type)).toContain("run")
    runtime.dispose()
    return runtime
  },
}

it.each(Object.entries(cases))("is collected — %s", async (_name, run) => {
  // Сильні посилання живуть лише в кадрі цієї функції.
  const refs = await (async () => {
    const runtime = await run()
    return {
      runtime: new WeakRef<object>(runtime),
      core: new WeakRef<object>(runtimeHandleOf(runtime).core),
    }
  })()
  // Кілька макрозадач: завершені ланцюжки обіцянок відпускають посилання.
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    gc()
  }
  const held = Object.entries(refs)
    .filter(([, ref]) => ref.deref() !== undefined)
    .map(([name]) => name)
  expect(held, "still referenced after dispose()").toEqual([])
})
